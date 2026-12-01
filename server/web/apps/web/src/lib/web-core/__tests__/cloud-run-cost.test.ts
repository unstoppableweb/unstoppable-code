// A cloud run's billing and cost (CAN-6881, cloud pipelines CP-52): the
// sandbox settlement sweep bills a run sandbox's compute to its run and the
// run owner's organization, and `core.cost.cloudRun.get` shows a run's cost
// as exactly the ledger entries charged to it, in all and per step.

import { Prisma } from '../../../../generated/client';

const RUN = '0b6c5b0e-6a5f-4c39-9a1e-3f4f7a1d2c11';
const ORG = '00000000-0000-4000-8000-00000000000a';
const ORG_ID = 42;
const RUN_SANDBOX = '11111111-1111-4111-8111-111111111111';
const CHAT_SANDBOX = '22222222-2222-4222-8222-222222222222';

interface Debit {
  readonly fundingOrganizationId: number | null;
  readonly amountCredits: Prisma.Decimal;
  readonly reason: string;
  readonly usageRequestId: string;
  readonly metadata: Record<string, unknown>;
}
const debits: Debit[] = [];
const settlements = new Map<string, Record<string, unknown>>();

jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudAccount: {
      findMany: async () => [
        { id: 1, userId: 7, coreContextAccountId: 'core-account' },
      ],
      updateMany: async () => ({ count: 1 }),
    },
    cloudSandboxSettlement: {
      findMany: async () => [...settlements.values()],
      upsert: async (args: {
        where: {
          coreSandboxId_billingGenerationId: { coreSandboxId: string };
        };
        create: Record<string, unknown>;
      }) => {
        const key = args.where.coreSandboxId_billingGenerationId.coreSandboxId;
        const row = settlements.get(key) ?? {
          id: settlements.size + 1,
          ...args.create,
          pendingChargeId: null,
          pendingChargeCredits: null,
          pendingChargeMetadata: null,
          costUnavailableAt: null,
          lastRegressionAt: null,
          lastSettledAt: null,
        };
        settlements.set(key, row);
        return row;
      },
      updateMany: async () => ({ count: 1 }),
    },
    webCoreCloudRunSandbox: {
      findUnique: async (args: { where: { coreSandboxId: string } }) =>
        args.where.coreSandboxId === RUN_SANDBOX
          ? {
              incarnation: 2,
              operation: {
                externalId: RUN,
                ownerKind: 'organization',
                ownerId: ORG,
              },
            }
          : null,
    },
    organization: {
      findFirst: async (args: { where: { externalId: string } }) =>
        args.where.externalId === ORG ? { id: ORG_ID, externalId: ORG } : null,
    },
    cloudWorkspace: { findFirst: async () => null },
    cloudWorktree: { findFirst: async () => null },
    cloudWorktreeRepository: { findMany: async () => [] },
  },
}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/agentic-core/config', () => ({
  getSandboxSpendMarkup: () => 1.5,
}));
jest.mock('@/lib/agentic-core/core-facade', () => ({
  CoreApiError: class extends Error {},
  getCoreFacade: () => ({
    listSandboxUsage: async () =>
      [RUN_SANDBOX, CHAT_SANDBOX].map((coreSandboxId) => ({
        coreSandboxId,
        status: 'STOPPED',
        billingGenerationId: '33333333-3333-4333-8333-333333333333',
        usageStatus: 'FINALIZED',
        activeCpuUsageMs: BigInt(600_000),
        runningDurationMs: BigInt(3_600_000),
        networkIngressBytes: BigInt(1_000),
        networkEgressBytes: BigInt(2_000),
        costUsd: '0.12345678',
      })),
  }),
}));
jest.mock('@/lib/llm-proxy/billing-source', () => ({
  ...jest.requireActual('@/lib/llm-proxy/billing-source'),
  resolveScopedOrgPool: async (organization: { id: number } | null) =>
    organization === null
      ? { status: 'wallet-only' }
      : { status: 'eligible', organizationId: organization.id },
}));
jest.mock('@/lib/billing/debit-with-org-fallback', () => ({
  DebitWithOrgFallbackError: class extends Error {},
  debitWithOrgFallback: async (request: Debit) => {
    debits.push(request);
    return { idempotent: false };
  },
}));

import { AI_CREDIT_USD_PER_CREDIT } from '@canopy/protocol/billing';
import {
  CORE_COST_CLOUD_RUN_QUERY_DEFINITIONS,
  type WorkerPipelineExecutionView,
} from '@canopy/protocol/canopy-core';
import { runSandboxSettlementSweep } from '@/lib/cloud/sandbox-settlement';
import type { BilledSource } from '@/lib/llm-proxy/billing-source';
import { capturedDebitDetails } from '@/lib/llm-proxy/gateway-forward';
import {
  isWebCoreOperation,
  webCoreGrants,
  webCoreManifestOperations,
} from '@/lib/web-core/manifest';
import { WebCoreError, refuse } from '@/lib/web-core/operations';
import {
  cloudRunChildrenReader,
  cloudRunCostView,
  cloudRunUsageOf,
  getWebCoreCloudRunCost,
  type CloudRunCostDeps,
  type CloudRunLedgerEntry,
} from '../cloud-run-cost';
import { cloudRunAiCreditsSessionId } from '../cloud-run-session-id';
import {
  AT,
  MINE,
  MemoryRuns,
  reported,
  runnerDetail,
} from './cloud-run-fixtures';
import { webCoreTestSession } from './outcome';

const SESSION = cloudRunAiCreditsSessionId(RUN);

function execution(
  status: WorkerPipelineExecutionView['execution']['status'] = 'running',
): WorkerPipelineExecutionView {
  return {
    execution: {
      executionId: RUN,
      pipelineId: 'shared:canopy-cloud:1',
      name: 'Nightly',
      status,
      runScope: 'global',
      definitionSource: 'shared',
      owner: `org:${ORG}`,
      workspaceId: null,
      worktreeId: null,
      parentExecutionId: null,
      startedAt: AT,
      completedAt: null,
      pendingPauseCount: 0,
      error: null,
    },
    detail: runnerDetail(),
  };
}

const source: BilledSource = {
  userId: 7,
  email: 'person@example.com',
  isGuest: false,
  fundingOrganizationId: ORG_ID,
  resolveModelLibraryAccess: async () => {
    throw new Error('not used');
  },
  session: {
    apiKeyId: 1,
    tokenHash: 'hash',
    coreSessionId: SESSION,
    spentCredits: '0',
    ceilingCredits: null,
  },
};

let nextId = 1;

/** A ledger USAGE row as `debitWithOrgFallback` writes one leg. */
function leg(
  reason: string,
  amount: Prisma.Decimal,
  metadata: Record<string, unknown>,
  minute: number,
  usageRequestId: string = `usage-${nextId}`,
): CloudRunLedgerEntry {
  return {
    id: nextId++,
    usageRequestId,
    reason,
    amountCredits: amount.negated().toFixed(6),
    metadata,
    createdAt: new Date(Date.UTC(2026, 10, 14, 10, minute)),
  };
}

/** A model call's debit as the proxy captures it, with its step route. */
function proxyDebit(
  gatewayCostUsd: number,
  step?: { jobId: string; stepId: string; attempt: number },
): { amountCredits: Prisma.Decimal; metadata: Record<string, unknown> } {
  const { amountCredits, metadata } = capturedDebitDetails(
    {
      gatewayCostUsd,
      inputTokens: 1000,
      outputTokens: 200,
      modelVersion: 'claude-sonnet-5-5',
    },
    'anthropic-messages',
    {
      claimedWorkOwner: null,
      ...(step === undefined
        ? {}
        : { pipelineRun: { operationId: RUN, ...step } }),
    },
    source,
  );
  return { amountCredits, metadata: { ...metadata } };
}

/** A model call the proxy billed to the run's session, as its ledger row. */
function proxyCall(
  gatewayCostUsd: number,
  minute: number,
  step?: { jobId: string; stepId: string; attempt: number },
): CloudRunLedgerEntry {
  const { amountCredits, metadata } = proxyDebit(gatewayCostUsd, step);
  return leg('llm_proxy_usage', amountCredits, metadata, minute);
}

/**
 * A model call an organization's pool paid only part of: `debitWithOrgFallback`
 * writes a personal and an organization leg, each with the whole call's
 * metadata.
 */
function splitProxyCall(
  gatewayCostUsd: number,
  minute: number,
  step: { jobId: string; stepId: string; attempt: number },
): CloudRunLedgerEntry[] {
  const { amountCredits, metadata } = proxyDebit(gatewayCostUsd, step);
  const orgPart = amountCredits.mul('0.25').toDecimalPlaces(6);
  return [
    leg('llm_proxy_usage', orgPart, metadata, minute, 'proxy-split:org:42'),
    leg(
      'llm_proxy_usage',
      amountCredits.minus(orgPart),
      metadata,
      minute,
      'proxy-split:user',
    ),
  ];
}

describe('cloud run billing (CAN-6881)', () => {
  beforeEach(() => {
    debits.length = 0;
    settlements.clear();
  });

  it("bills a run sandbox's compute to its run and its owner's organization, and any other sandbox as before", async () => {
    const result = await runSandboxSettlementSweep();
    expect(result.failedAccounts).toBe(0);
    expect(result.chargedSettlements).toBe(2);
    const run = debits.find(
      (debit) => debit.metadata.coreSandboxId === RUN_SANDBOX,
    );
    const chat = debits.find(
      (debit) => debit.metadata.coreSandboxId === CHAT_SANDBOX,
    );
    expect(run).toMatchObject({
      reason: 'cloud_sandbox_usage',
      fundingOrganizationId: ORG_ID,
      metadata: {
        source: 'cloud-run-sandbox',
        cloudRunOperationId: RUN,
        cloudRunIncarnation: 2,
      },
    });
    // A sandbox no run or project claims settles against the wallet only,
    // untagged, as before.
    expect(chat).toMatchObject({
      fundingOrganizationId: null,
      metadata: { source: 'cloud-sandbox' },
    });
    expect(chat?.metadata).not.toHaveProperty('cloudRunOperationId');
    // Both at Core's cost with the markup: the same charge either way.
    expect(run?.amountCredits.toFixed(6)).toBe(chat?.amountCredits.toFixed(6));
  });

  it("shows a run's cost as exactly the ledger entries charged to it, in all and per step", async () => {
    await runSandboxSettlementSweep();
    const sandbox = debits.find(
      (debit) => debit.metadata.coreSandboxId === RUN_SANDBOX,
    );
    if (sandbox === undefined) throw new Error('No sandbox debit.');
    // The organization's pool paid part of the sandbox and the person the
    // rest: a split debit writes two legs, each with the whole metadata.
    const orgPart = sandbox.amountCredits.mul('0.4').toDecimalPlaces(6);
    const entries: CloudRunLedgerEntry[] = [
      // The host numbers attempts from 0: two attempts of one step.
      proxyCall(0.0731, 1, { jobId: 'build', stepId: 'ask', attempt: 0 }),
      proxyCall(0.2042, 2, { jobId: 'build', stepId: 'ask', attempt: 1 }),
      proxyCall(0.0119, 3, { jobId: 'build', stepId: 'review', attempt: 1 }),
      // A call made without a step route counts for the run only.
      proxyCall(0.0333, 4),
      // A call split between the organization and the person: both legs'
      // amounts, its tokens and its turn once.
      ...splitProxyCall(0.0412, 4, {
        jobId: 'build',
        stepId: 'review',
        attempt: 1,
      }),
      leg('cloud_sandbox_usage', orgPart, sandbox.metadata, 5),
      leg(
        'cloud_sandbox_usage',
        sandbox.amountCredits.minus(orgPart),
        sandbox.metadata,
        5,
      ),
    ];
    const view = cloudRunCostView(execution(), entries);
    expect(
      CORE_COST_CLOUD_RUN_QUERY_DEFINITIONS[
        'core.cost.cloudRun.get'
      ].result.safeParse(view).success,
    ).toBe(true);

    // The ledger's own arithmetic: every entry's amount, at the catalog rate.
    const charged = (rows: readonly CloudRunLedgerEntry[]): Prisma.Decimal =>
      rows.reduce(
        (sum, row) => sum.plus(new Prisma.Decimal(row.amountCredits).negated()),
        new Prisma.Decimal(0),
      );
    const usd = (rows: readonly CloudRunLedgerEntry[]): number =>
      charged(rows).mul(String(AI_CREDIT_USD_PER_CREDIT)).toNumber();
    expect(view.run.totals.usd).toBeCloseTo(usd(entries), 12);
    expect(view.run.totals.byBilling.ai_credits).toBe(view.run.totals.usd);
    expect(view.run.totals.bySource.pipeline).toBe(view.run.totals.usd);

    // Each step is its own calls, every attempt counted; nothing else is.
    const [ask, review] = [
      view.steps.find((step) => step.stepId === 'ask'),
      view.steps.find((step) => step.stepId === 'review'),
    ];
    expect(ask).toMatchObject({
      jobId: 'build',
      label: 'Ask',
      attemptCount: 2,
    });
    expect(ask?.totals.usd).toBeCloseTo(usd(entries.slice(0, 2)), 12);
    // A step the detail doesn't name yet reads as its id.
    expect(review).toMatchObject({ label: 'review', attemptCount: 1 });
    expect(review?.totals.usd).toBeCloseTo(
      usd([...entries.slice(2, 3), ...entries.slice(4, 6)]),
      12,
    );
    expect(review?.totals.tokens).toMatchObject({ input: 2000, output: 400 });
    expect(view.run.agentStepCount).toBe(2);
    // The run is its steps and what no step claims: the unrouted call and
    // its sandbox's compute, both legs.
    const unclaimed =
      view.run.totals.usd - (ask?.totals.usd ?? 0) - (review?.totals.usd ?? 0);
    expect(unclaimed).toBeCloseTo(
      usd([...entries.slice(3, 4), ...entries.slice(6)]),
      12,
    );
    // Five calls: the split one's tokens and turn count once.
    expect(view.run.totals.tokens).toMatchObject({ input: 5000, output: 1000 });
    expect(view.byModel).toEqual([
      expect.objectContaining({ model: 'claude-sonnet-5-5', turnCount: 5 }),
    ]);
    expect(view.updatedAt).toBe(
      new Date(Date.UTC(2026, 10, 14, 10, 5)).toISOString(),
    );
    expect(view.run.status).toBe('running');
    expect(cloudRunCostView(execution('success'), []).run).toMatchObject({
      status: 'succeeded',
      totals: { usd: 0 },
      agentStepCount: 0,
    });
  });

  it("shows a root run's child runs, each as its own row, within the root's total", () => {
    // A read-only job's variant runs as a child in a sandbox of its own, with
    // its own session (CAN-6892); a child in its parent's host bills its calls
    // on the root's session, tagged with it (CAN-6868).
    const VARIANT = '7c1f4b2a-0000-4000-8000-0000000000c1';
    const NESTED = '7c1f4b2a-0000-4000-8000-0000000000c2';
    const own = proxyCall(0.01, 1, {
      jobId: 'build',
      stepId: 'ask',
      attempt: 0,
    });
    const variantSandbox = leg(
      'cloud_sandbox_usage',
      new Prisma.Decimal('0.004'),
      { cloudRunOperationId: VARIANT },
      2,
    );
    const variantCall = leg(
      'llm_proxy_usage',
      new Prisma.Decimal('0.02'),
      {
        ...proxyDebit(0.02).metadata,
        coreAgentSessionId: cloudRunAiCreditsSessionId(VARIANT),
      },
      3,
    );
    const nestedCall = leg(
      'llm_proxy_usage',
      new Prisma.Decimal('0.03'),
      {
        ...proxyDebit(0.03).metadata,
        pipelineRun: {
          operationId: NESTED,
          jobId: 'review',
          stepId: 'ask',
          attempt: 0,
        },
      },
      4,
    );
    const rootSandbox = leg(
      'cloud_sandbox_usage',
      new Prisma.Decimal('0.005'),
      { cloudRunOperationId: RUN },
      5,
    );
    const entries = [own, variantSandbox, variantCall, nestedCall, rootSandbox];
    const view = cloudRunCostView(execution('success'), entries, [
      { executionId: VARIANT, pipelineName: 'Nightly' },
      { executionId: NESTED, pipelineName: 'Review' },
    ]);
    expect(
      CORE_COST_CLOUD_RUN_QUERY_DEFINITIONS[
        'core.cost.cloudRun.get'
      ].result.safeParse(view).success,
    ).toBe(true);
    const usd = (rows: readonly CloudRunLedgerEntry[]): number =>
      rows
        .reduce(
          (sum, row) =>
            sum.plus(new Prisma.Decimal(row.amountCredits).negated()),
          new Prisma.Decimal(0),
        )
        .mul(String(AI_CREDIT_USD_PER_CREDIT))
        .toNumber();
    // The root's total is its whole tree, as the budget it is held to is.
    expect(view.run.totals.usd).toBeCloseTo(usd(entries), 12);
    expect(view.childRuns).toEqual([
      expect.objectContaining({
        executionId: VARIANT,
        pipelineName: 'Nightly',
        agentStepCount: 0,
      }),
      expect.objectContaining({
        executionId: NESTED,
        pipelineName: 'Review',
        agentStepCount: 1,
      }),
    ]);
    expect(view.childRuns[0]?.usd).toBeCloseTo(
      usd([variantSandbox, variantCall]),
      12,
    );
    expect(view.childRuns[1]?.usd).toBeCloseTo(usd([nestedCall]), 12);
    // The steps are the root's own; a child's count in its row.
    expect(
      view.steps.map((step) => [step.executionId, step.jobId, step.stepId]),
    ).toEqual([[RUN, 'build', 'ask']]);
    expect(view.run.agentStepCount).toBe(2);
    // A child's own view keeps only its own.
    expect(
      cloudRunCostView(
        {
          ...execution('success'),
          execution: {
            ...execution('success').execution,
            executionId: VARIANT,
            parentExecutionId: RUN,
          },
        },
        [variantSandbox, variantCall],
      ).childRuns,
    ).toEqual([]);
  });

  it('never rounds an amount the ledger could not have written', () => {
    expect(() =>
      cloudRunCostView(execution(), [
        {
          id: 1,
          usageRequestId: null,
          reason: 'llm_proxy_usage',
          amountCredits: '-0.1234567',
          metadata: {},
          createdAt: new Date(),
        },
      ]),
    ).toThrow('Unreadable ledger amount');
  });
});

describe('core.cost.cloudRun.get (CAN-6881)', () => {
  const ME = webCoreTestSession(1);

  function deps(overrides: Partial<CloudRunCostDeps> = {}): CloudRunCostDeps {
    return {
      enabled: async () => true,
      run: async () => execution(),
      ledger: async () => [proxyCall(0.05, 1)],
      children: async () => [],
      ...overrides,
    };
  }

  async function refusal(promise: Promise<unknown>): Promise<unknown> {
    try {
      await promise;
    } catch (error) {
      if (error instanceof WebCoreError) return error.payload;
      throw error;
    }
    throw new Error('Not refused.');
  }

  it('serves the cost of a run the caller may read, under the cost read grant', async () => {
    expect(isWebCoreOperation('core.cost.cloudRun.get')).toBe(true);
    // A signed-in user holds its grant; a guest does not. While the flag is
    // off for the caller (the `unavailable` set) the manifest leaves it out.
    const grants = webCoreGrants('user:u-1');
    const offered = (unavailable: ReadonlySet<string>): string[] =>
      webCoreManifestOperations(grants, unavailable, false)
        .filter((operation) => operation.available)
        .map((operation) => operation.name);
    expect(offered(new Set())).toContain('core.cost.cloudRun.get');
    expect(offered(new Set(['core.cost.cloudRun.get']))).not.toContain(
      'core.cost.cloudRun.get',
    );
    expect(webCoreGrants('guest:g-1').has('core.cost.read')).toBe(false);
    const ledgerFor: string[] = [];
    const view = await getWebCoreCloudRunCost(
      ME,
      { executionId: RUN },
      deps({
        ledger: async (operationId) => {
          ledgerFor.push(operationId);
          return [proxyCall(0.05, 1)];
        },
      }),
    );
    expect(ledgerFor).toEqual([RUN]);
    expect(view.run.totals.usd).toBeGreaterThan(0);
  });

  it('names each child run as its newest report names it', async () => {
    // A child in its parent's host carries no workflow document in its
    // start: only its runner's report names its workflow.
    const store = new MemoryRuns();
    const root = store.add(MINE);
    const child = store.add(MINE);
    const silent = store.add(MINE);
    store.append(child.record.operationId, 'execution', {
      item: {
        kind: 'execution',
        event: 'started',
        execution: reported(child, { name: 'Review' }),
      },
    });
    const children = await cloudRunChildrenReader({
      descendants: async (rootId) =>
        rootId === root.record.operationId
          ? [child.record.operationId, silent.record.operationId, 'gone']
          : [],
      getRun: (id) => store.getRun(id),
      latestReport: (id) => store.latestReport(id),
    })(root.record.operationId);
    expect(children).toEqual([
      { executionId: child.record.operationId, pipelineName: 'Review' },
      {
        executionId: silent.record.operationId,
        pipelineName: expect.any(String),
      },
    ]);
    expect(children[1]?.pipelineName).not.toBe('Review');
  });

  it("reads a root run's whole tree, and a child run's own entries only", async () => {
    const CHILD = '7c1f4b2a-0000-4000-8000-0000000000c1';
    const reads: string[] = [];
    const childrenOf: string[] = [];
    const tracking = deps({
      ledger: async (operationId, scope) => {
        reads.push(`${operationId} ${scope}`);
        return [proxyCall(0.05, 1)];
      },
      children: async (operationId) => {
        childrenOf.push(operationId);
        return [{ executionId: CHILD, pipelineName: 'Nightly' }];
      },
    });
    await getWebCoreCloudRunCost(ME, { executionId: RUN }, tracking);
    await getWebCoreCloudRunCost(
      ME,
      { executionId: CHILD },
      {
        ...tracking,
        run: async () => ({
          ...execution(),
          execution: {
            ...execution().execution,
            executionId: CHILD,
            parentExecutionId: RUN,
          },
        }),
      },
    );
    expect(reads).toEqual([`${RUN} tree`, `${CHILD} run`]);
    expect(childrenOf).toEqual([RUN]);
  });

  it("refuses while cloud runs are off, a run the caller can't read and a ledger it can't read, each with its own kind", async () => {
    expect(
      await refusal(
        getWebCoreCloudRunCost(
          ME,
          { executionId: RUN },
          deps({ enabled: async () => false }),
        ),
      ),
    ).toMatchObject({ kind: 'capability_unavailable' });
    // The run reads' own not-found is answered with this operation's code.
    expect(
      await refusal(
        getWebCoreCloudRunCost(
          ME,
          { executionId: RUN },
          deps({
            run: async () => {
              throw refuse('not_found', 'This run was not found.', {
                code: 'worker.pipeline.executionNotFound',
              });
            },
          }),
        ),
      ),
    ).toMatchObject({ kind: 'not_found', code: 'core.cost.notFound' });
    expect(
      await refusal(
        getWebCoreCloudRunCost(
          ME,
          { executionId: RUN },
          deps({
            ledger: async () => {
              throw new Error('The database did not answer.');
            },
          }),
        ),
      ),
    ).toMatchObject({ kind: 'unavailable', retry: { kind: 'same_request' } });
  });
});

// CAN-6868: a child run's model calls bill on its root run's session, tagged
// with the child; each run's cost keeps only its own.
describe('the model calls a child run and its root each own', () => {
  const ROOT = '7c1f4b2a-0000-4000-8000-0000000000aa';
  const CHILD = '7c1f4b2a-0000-4000-8000-0000000000bb';
  const call = (operationId?: string) => ({
    reason: 'llm_proxy_usage',
    metadata:
      operationId === undefined
        ? {}
        : { pipelineRun: { operationId, jobId: 'j', stepId: 's', attempt: 0 } },
  });
  it('keeps a call with the run its step was, and an untagged one with the root', () => {
    expect(cloudRunUsageOf(call(ROOT), ROOT, ROOT)).toBe(true);
    expect(cloudRunUsageOf(call(CHILD), ROOT, ROOT)).toBe(false);
    expect(cloudRunUsageOf(call(), ROOT, ROOT)).toBe(true);
    expect(cloudRunUsageOf(call(CHILD), CHILD, ROOT)).toBe(true);
    expect(cloudRunUsageOf(call(ROOT), CHILD, ROOT)).toBe(false);
    expect(cloudRunUsageOf(call(), CHILD, ROOT)).toBe(false);
    // A run's sandbox usage is its own as the query selected it.
    expect(
      cloudRunUsageOf(
        { reason: 'cloud_sandbox_usage', metadata: {} },
        CHILD,
        ROOT,
      ),
    ).toBe(true);
  });
});
