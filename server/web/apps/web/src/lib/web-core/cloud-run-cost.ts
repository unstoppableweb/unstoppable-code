// ---------------------------------------------------------------------------
// A cloud run's cost (CAN-6881, cloud pipelines CP-52): `core.cost.cloudRun.get`
// and the spend the run supervisor holds against the run's caps.
//
// A cloud run is charged in AI Credits through two paths, both written to the
// ledger as USAGE entries:
//
// - its model calls, which the LLM proxy bills to the run's AI Credits session
//   (`pipeline-run:<operationId>`, `llm_proxy_usage`), each tagged with the
//   job, step and attempt its route was issued for (CAN-6375);
// - its sandbox compute, which the sandbox settlement sweep bills once each of
//   the run's sandboxes stops (`cloud_sandbox_usage`), tagged with the run
//   (`sandbox-settlement.ts`).
//
// The cost a person sees is the sum of exactly those entries: nothing is
// estimated, and every figure is the entries' amounts at the catalog's USD
// rate per credit. Amounts are summed as integer micro-credits (the ledger's
// six decimal places), so the run's total is the ledger's to the last digit.
// ---------------------------------------------------------------------------

import 'server-only';
import { AI_CREDIT_USD_PER_CREDIT } from '@canopy/protocol/billing';
import {
  CORE_COST_CLOUD_RUN_QUERY_DEFINITIONS,
  type CostCloudRunRequestSchema,
  type PipelineRunCostViewSchema,
  type WorkerPipelineExecutionView,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import { cloudPipelineRunsEnabled } from '@/lib/web-core/cloud-pipeline-flag';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  WebCoreError,
  defineWebCoreOperation,
  refuse,
} from '@/lib/web-core/operations';
import {
  CLOUD_RUN_LEDGER_RUN_KEY,
  cloudRunAiCreditsSessionId,
  cloudRunOfAiCreditsSession,
} from './cloud-run-session-id';
import type {
  WebCoreExecutionEventRecord,
  WebCoreOperationView,
} from './run-records';

type CostView = z.input<typeof PipelineRunCostViewSchema>;
type Totals = CostView['run']['totals'];

/** The ledger reason of a model call the LLM proxy billed. */
export const CLOUD_RUN_PROXY_USAGE_REASON = 'llm_proxy_usage';

/** One USAGE entry of the AI Credits ledger charged to a cloud run. */
export interface CloudRunLedgerEntry {
  readonly id: number;
  /**
   * The debit's usage key. A split debit's personal and organization legs
   * share it, suffixed `:user` and `:org:<id>`, and each carries the whole
   * call's metadata.
   */
  readonly usageRequestId: string | null;
  readonly reason: string;
  /** The entry's signed amount, as the ledger's decimal text: a debit is negative. */
  readonly amountCredits: string;
  readonly metadata: unknown;
  readonly createdAt: Date;
}

/** Credits in millionths, the ledger's precision (`Decimal(12, 6)`). */
const MICRO = BigInt(1_000_000);

/**
 * An entry's charge in micro-credits: the debit's magnitude. A value the
 * ledger could not have written (more than six decimals, not a number) is
 * refused, never rounded: the view must equal the ledger.
 */
export function chargedMicroCredits(amountCredits: string): bigint {
  const match = /^(-)?(\d+)(?:\.(\d{1,6}))?$/.exec(amountCredits.trim());
  if (match === null)
    throw new Error(`Unreadable ledger amount: ${amountCredits}`);
  const whole = BigInt(match[2] ?? '0');
  const fraction = BigInt((match[3] ?? '').padEnd(6, '0'));
  return whole * MICRO + fraction;
}

/** A split debit's legs share the base key `debitWithOrgFallback` suffixes. */
const SPLIT_LEG_SUFFIX = /:(user|org:[0-9]+)$/;

/** The logical debit an entry is a leg of: its usage key less a split suffix. */
function debitKey(entry: CloudRunLedgerEntry): string {
  return (entry.usageRequestId ?? `id:${entry.id}`).replace(
    SPLIT_LEG_SUFFIX,
    '',
  );
}

/** Micro-credits in USD at the catalog rate. */
export function microCreditsToUsd(micro: bigint): number {
  return (Number(micro) * AI_CREDIT_USD_PER_CREDIT) / Number(MICRO);
}

/**
 * The AI Credits charged to a run: every entry's charge, summed exactly. The
 * run supervisor holds it against the run's spend cap (CAN-6881).
 */
export function cloudRunChargedCredits(
  entries: readonly CloudRunLedgerEntry[],
): number {
  const micro = entries.reduce(
    (sum, entry) => sum + chargedMicroCredits(entry.amountCredits),
    BigInt(0),
  );
  return Number(micro) / Number(MICRO);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function count(value: unknown): number {
  const parsed = typeof value === 'string' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0
    ? Math.floor(parsed)
    : 0;
}

/** The step a model call's route was issued for, from its debit's metadata. */
function stepOf(
  metadata: Record<string, unknown>,
): { jobId: string; stepId: string; attempt: number } | null {
  const run = metadata.pipelineRun;
  if (!isRecord(run)) return null;
  const { jobId, stepId, attempt } = run;
  if (typeof jobId !== 'string' || typeof stepId !== 'string') return null;
  return {
    jobId,
    stepId,
    // Attempts count from 0, as the host numbers them.
    attempt:
      typeof attempt === 'number' && Number.isInteger(attempt) && attempt >= 0
        ? attempt
        : 0,
  };
}

interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * A proxy debit's tokens. Responses usage counts cached input inside
 * `inputTokens`, as the proxy records it; Anthropic's counts it apart.
 */
function tokensOf(metadata: Record<string, unknown>): TokenCounts {
  const cacheRead = count(metadata.cacheReadInputTokens);
  const input = count(metadata.inputTokens);
  return {
    input:
      metadata.wireApi === 'responses' ? Math.max(0, input - cacheRead) : input,
    output: count(metadata.outputTokens),
    cacheRead,
    cacheWrite: count(metadata.cacheCreationInputTokens),
  };
}

/** Running sums of one row of the view. */
interface Sums {
  micro: bigint;
  tokens: TokenCounts;
  models: Set<string>;
}

function emptySums(): Sums {
  return {
    micro: BigInt(0),
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    models: new Set(),
  };
}

function add(sums: Sums, micro: bigint, tokens: TokenCounts | null): void {
  sums.micro += micro;
  if (tokens === null) return;
  sums.tokens.input += tokens.input;
  sums.tokens.output += tokens.output;
  sums.tokens.cacheRead += tokens.cacheRead;
  sums.tokens.cacheWrite += tokens.cacheWrite;
}

/** Totals for a sum: all of it pipeline work billed to AI Credits. */
function totalsOf(sums: Sums): Totals {
  const usd = microCreditsToUsd(sums.micro);
  return {
    usd,
    bySource: {
      chat: 0,
      pipeline: usd,
      subagents: 0,
      delegations: 0,
      background: 0,
    },
    byBilling: {
      subscription: 0,
      ai_credits: usd,
      account_proxy: 0,
      api_key: 0,
      org_gateway: 0,
      local: 0,
      unknown: 0,
    },
    tokens: {
      input: sums.tokens.input,
      output: sums.tokens.output,
      cacheReadInputTokens: sums.tokens.cacheRead,
      cacheCreationInputTokens: sums.tokens.cacheWrite,
      reasoningOutputTokens: 0,
    },
    notPricedCount: 0,
    hasEstimate: false,
  };
}

const RUN_STATUS: Readonly<
  Record<
    WorkerPipelineExecutionView['execution']['status'],
    CostView['run']['status']
  >
> = {
  pending: 'running',
  running: 'running',
  paused: 'running',
  success: 'succeeded',
  failure: 'failed',
  cancelled: 'cancelled',
};

/** A run under a root run, as the root's cost view lists it (CAN-6892). */
export interface CloudRunCostChild {
  readonly executionId: string;
  readonly pipelineName: string;
}

/**
 * The run an entry is charged for: a sandbox's run, the run a model call's
 * step was, else the run whose session it billed (a call its owner routed
 * without a step); anything else is the root's.
 */
function runOfEntry(entry: CloudRunLedgerEntry, rootId: string): string {
  const metadata = isRecord(entry.metadata) ? entry.metadata : {};
  if (entry.reason !== CLOUD_RUN_PROXY_USAGE_REASON) {
    const run = metadata[CLOUD_RUN_LEDGER_RUN_KEY];
    return typeof run === 'string' ? run.toLowerCase() : rootId;
  }
  const tagged = isRecord(metadata.pipelineRun)
    ? metadata.pipelineRun.operationId
    : undefined;
  if (typeof tagged === 'string') return tagged.toLowerCase();
  const session = metadata.coreAgentSessionId;
  return (
    cloudRunOfAiCreditsSession(
      typeof session === 'string' ? session : null,
    )?.toLowerCase() ?? rootId
  );
}

/** Each physical job's steps, named as the run's detail names them. */
function stepNames(
  view: WorkerPipelineExecutionView,
): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const job of view.detail?.jobs ?? [])
    for (const variant of job.variants)
      for (const step of variant.steps)
        names.set(`${variant.jobId}\0${step.stepId}`, step.name);
  return names;
}

/**
 * The cost view of a cloud run from its ledger entries. Pure: the run's total
 * is the sum of every entry, each step's the sum of the model calls its routes
 * made, and what no step claims (sandbox compute, an unrouted call) counts
 * for the run only. Every leg of a split debit counts for the amounts; its
 * tokens and its turn count once.
 *
 * A root run's entries are its tree's, as its budget is (CAN-6892): each run
 * under it that was charged, a read-only job's variant or a child workflow,
 * is a child run row with its own steps counted, and `steps` lists the
 * root's own, as desktop's run view does.
 */
export function cloudRunCostView(
  view: WorkerPipelineExecutionView,
  entries: readonly CloudRunLedgerEntry[],
  children: readonly CloudRunCostChild[] = [],
): CostView {
  const { execution } = view;
  const rootId = execution.executionId.toLowerCase();
  const names = stepNames(view);
  const run = emptySums();
  const childSums = new Map<string, { micro: bigint; steps: number }>(
    children.map((child) => [
      child.executionId.toLowerCase(),
      { micro: BigInt(0), steps: 0 },
    ]),
  );
  const byModel = new Map<string, Sums & { turns: number }>();
  const steps = new Map<
    string,
    Sums & {
      executionId: string;
      jobId: string;
      stepId: string;
      attempts: Set<number>;
    }
  >();
  let agentSteps = 0;
  let latest: Date | null = null;
  const counted = new Set<string>();
  for (const entry of [...entries].sort((left, right) => left.id - right.id)) {
    const micro = chargedMicroCredits(entry.amountCredits);
    const metadata = isRecord(entry.metadata) ? entry.metadata : {};
    const proxy = entry.reason === CLOUD_RUN_PROXY_USAGE_REASON;
    // A later leg of a split debit adds its amount only.
    const firstLeg = !counted.has(debitKey(entry));
    counted.add(debitKey(entry));
    const tokens = proxy && firstLeg ? tokensOf(metadata) : null;
    const model =
      proxy && typeof metadata.modelVersion === 'string'
        ? metadata.modelVersion
        : null;
    add(run, micro, tokens);
    const owner = runOfEntry(entry, rootId);
    const child =
      owner === rootId
        ? undefined
        : (childSums.get(owner) ?? { micro: BigInt(0), steps: 0 });
    if (child !== undefined) {
      child.micro += micro;
      childSums.set(owner, child);
    }
    if (model !== null) {
      run.models.add(model);
      const row = byModel.get(model) ?? { ...emptySums(), turns: 0 };
      add(row, micro, tokens);
      if (firstLeg) row.turns += 1;
      byModel.set(model, row);
    }
    if (latest === null || entry.createdAt > latest) latest = entry.createdAt;
    const step = proxy ? stepOf(metadata) : null;
    if (step === null) continue;
    const key = `${owner}\0${step.jobId}\0${step.stepId}`;
    let row = steps.get(key);
    if (row === undefined) {
      row = {
        ...emptySums(),
        executionId: owner,
        jobId: step.jobId,
        stepId: step.stepId,
        attempts: new Set(),
      };
      steps.set(key, row);
      agentSteps += 1;
      if (child !== undefined) child.steps += 1;
    }
    add(row, micro, tokens);
    row.attempts.add(step.attempt);
    if (model !== null) row.models.add(model);
  }
  return {
    run: {
      executionId: execution.executionId,
      pipelineName: execution.name,
      startedAt: execution.startedAt,
      status: RUN_STATUS[execution.status],
      totals: totalsOf(run),
      agentStepCount: agentSteps,
    },
    updatedAt: latest === null ? null : latest.toISOString(),
    // The root's own steps, as desktop's run view lists them: a child's
    // steps count in its child run row.
    steps: [...steps.values()]
      .filter((row) => row.executionId === rootId)
      .map((row) => {
        const [model] = [...row.models];
        return {
          jobId: row.jobId,
          stepId: row.stepId,
          label: names.get(`${row.jobId}\0${row.stepId}`) ?? row.stepId,
          attemptCount: Math.max(1, row.attempts.size),
          ...(model === undefined ? {} : { model }),
          totals: totalsOf(row),
          executionId: execution.executionId,
        };
      }),
    subagents: [],
    delegations: [],
    // Each run under the root that was charged anything, as desktop lists a
    // child run with cost records.
    childRuns: [...childSums.entries()]
      .filter(([, sums]) => sums.micro > BigInt(0))
      .map(([executionId, sums]) => ({
        executionId,
        pipelineName:
          children.find(
            (child) => child.executionId.toLowerCase() === executionId,
          )?.pipelineName ?? execution.name,
        usd: microCreditsToUsd(sums.micro),
        agentStepCount: sums.steps,
      })),
    byModel: [...byModel.entries()].map(([model, row]) => ({
      model,
      turnCount: row.turns,
      usd: microCreditsToUsd(row.micro),
      notPricedCount: 0,
      tokens: totalsOf(row).tokens,
    })),
  };
}

/** What `core.cost.cloudRun.get` reads; injectable for tests. */
export interface CloudRunCostDeps {
  readonly enabled: (session: WebCoreSession) => Promise<boolean>;
  /**
   * The run with its detail, as `worker.pipeline.execution.get` reads it for
   * the caller: refused with `not_found` when the caller can't read it.
   */
  readonly run: (
    session: WebCoreSession,
    executionId: string,
  ) => Promise<WorkerPipelineExecutionView>;
  /**
   * The USAGE entries charged to the run, any order: its own (`run`), or its
   * whole tree's for a root run (`tree`).
   */
  readonly ledger: (
    operationId: string,
    scope: 'run' | 'tree',
  ) => Promise<readonly CloudRunLedgerEntry[]>;
  /** The runs under a root run, with their workflows' names. */
  readonly children: (
    rootOperationId: string,
  ) => Promise<readonly CloudRunCostChild[]>;
}

function notFound(): WebCoreError {
  return refuse('not_found', 'This run was not found.', {
    code: 'core.cost.notFound',
    details: { reason: 'NOT_FOUND' },
  });
}

export async function getWebCoreCloudRunCost(
  session: WebCoreSession,
  params: z.output<typeof CostCloudRunRequestSchema>,
  deps: CloudRunCostDeps,
): Promise<CostView> {
  if (!(await deps.enabled(session)))
    throw refuse('capability_unavailable', "Cloud runs aren't available.");
  let view: WorkerPipelineExecutionView;
  try {
    view = await deps.run(session, params.executionId);
  } catch (error) {
    // The run reads answer their own code; this operation answers its own.
    if (error instanceof WebCoreError && error.payload.kind === 'not_found')
      throw notFound();
    throw error;
  }
  // A root run's cost is its tree's, as its budget is (CAN-6892).
  const root = view.execution.parentExecutionId === null;
  let entries: readonly CloudRunLedgerEntry[];
  let children: readonly CloudRunCostChild[];
  try {
    [entries, children] = await Promise.all([
      deps.ledger(view.execution.executionId, root ? 'tree' : 'run'),
      root ? deps.children(view.execution.executionId) : [],
    ]);
  } catch (error) {
    throw refuse('unavailable', "The run's cost couldn't be read.", {
      retry: { kind: 'same_request' },
      cause: error,
    });
  }
  return cloudRunCostView(view, entries, children);
}

/**
 * The USAGE entries charged to a run. Served by two partial expression
 * indexes: `ai_credit_ledger_entries_cloud_chat_session_idx` for its model
 * calls and `ai_credit_ledger_entries_cloud_run_idx` for its sandboxes. The
 * reasons and the metadata keys are written into the SQL, not bound: a bound
 * value never proves a partial index's predicate or matches its expression.
 * They are `CLOUD_RUN_PROXY_USAGE_REASON`, the settlement sweep's
 * `cloud_sandbox_usage` and `CLOUD_RUN_LEDGER_RUN_KEY`.
 */
export async function readCloudRunLedger(
  operationId: string,
  /**
   * `run` (default): the run's own entries, for its cost. `tree`: its child
   * runs' model calls too, which bill on its session, for the spend its
   * budget enforces (CAN-6868).
   */
  scope: 'run' | 'tree' = 'run',
): Promise<readonly CloudRunLedgerEntry[]> {
  const { prisma } = await import('@/lib/prisma');
  const { getWebCoreOperation } = await import('./run-records');
  const {
    CLOUD_RUN_CHILD_CHAIN_MAX,
    CloudRunChildStartSchema,
    cloudRunChildStartOf,
  } = await import('./cloud-run-child-start');
  const runId = operationId.toLowerCase();
  const run = await getWebCoreOperation(runId);
  const rootId = (run?.record.rootOperationId ?? runId).toLowerCase();
  // A child in its parent's host bills its model calls on the session of
  // the run whose host it runs in, each tagged with the run whose step it
  // was: the root run, or a delegated run in a sandbox of its own (part 3),
  // which has a session of its own (CAN-6868).
  let billedOn = runId;
  for (
    let at = run, depth = 0;
    at !== null &&
    depth < CLOUD_RUN_CHILD_CHAIN_MAX &&
    cloudRunChildStartOf(at)?.child.placement === 'parent_host';
    depth += 1
  ) {
    billedOn = at.record.parentOperationId?.toLowerCase() ?? rootId;
    at = await getWebCoreOperation(billedOn);
  }
  const sessions = [cloudRunAiCreditsSessionId(billedOn)];
  const runIds = [runId];
  // The tree's spend: its children's own sessions and sandboxes too.
  if (scope === 'tree' && runId === rootId)
    for (const descendant of await prisma.webCoreOperation.findMany({
      where: { rootExternalId: rootId, externalId: { not: rootId } },
      select: { externalId: true, startParams: true },
    })) {
      const id = descendant.externalId.toLowerCase();
      runIds.push(id);
      if (
        CloudRunChildStartSchema.safeParse(descendant.startParams).data?.child
          .placement === 'own_sandbox'
      )
        sessions.push(cloudRunAiCreditsSessionId(id));
    }
  const rows = await prisma.$queryRaw<
    {
      id: number;
      usage_request_id: string | null;
      reason: string;
      amount_credits: string;
      metadata: unknown;
      created_at: Date;
    }[]
  >`
    SELECT id, usage_request_id, reason, amount_credits::text AS amount_credits,
      metadata, created_at
    FROM ai_credit_ledger_entries
    WHERE transaction_type = 'USAGE'
      AND (
        (reason = 'llm_proxy_usage'
          AND metadata->>'coreAgentSessionId' = ANY(${sessions}))
        OR (reason = 'cloud_sandbox_usage'
          AND metadata->>'cloudRunOperationId' = ANY(${runIds}))
      )
  `;
  return rows
    .filter((row) => scope === 'tree' || cloudRunUsageOf(row, runId, billedOn))
    .map((row) => ({
      id: row.id,
      usageRequestId: row.usage_request_id,
      reason: row.reason,
      amountCredits: row.amount_credits,
      metadata: row.metadata,
      createdAt: row.created_at,
    }));
}

/**
 * Whether a USAGE entry is the run's own: a model call tagged with its
 * step, or, for the root run, one tagged with no run (a route its owner
 * minted). A child run's calls are its own, not its root's.
 */
export function cloudRunUsageOf(
  row: { readonly reason: string; readonly metadata: unknown },
  runId: string,
  rootId: string,
): boolean {
  if (row.reason !== 'llm_proxy_usage') return true;
  const tagged =
    isRecord(row.metadata) && isRecord(row.metadata.pipelineRun)
      ? row.metadata.pipelineRun.operationId
      : undefined;
  return typeof tagged === 'string'
    ? tagged.toLowerCase() === runId
    : runId === rootId;
}

/** What naming a root run's children reads; injectable for tests. */
export interface CloudRunChildrenPorts {
  /** The ids of the runs under the root, oldest first. */
  readonly descendants: (rootOperationId: string) => Promise<readonly string[]>;
  readonly getRun: (
    operationId: string,
  ) => Promise<WebCoreOperationView | null>;
  /** The run's newest report event, as the run reads read it. */
  readonly latestReport: (
    operationId: string,
  ) => Promise<WebCoreExecutionEventRecord | null>;
}

/**
 * The runs under a root run, named as their run views name them: from the
 * run's newest report, which names a child in its parent's host whose start
 * carries no workflow document, else from its start.
 */
export function cloudRunChildrenReader(
  ports: CloudRunChildrenPorts,
): (rootOperationId: string) => Promise<readonly CloudRunCostChild[]> {
  return async (rootOperationId) => {
    const { cloudRunExecution, reportedView } =
      await import('./cloud-run-projection');
    const children: CloudRunCostChild[] = [];
    for (const id of await ports.descendants(rootOperationId)) {
      const operation = await ports.getRun(id);
      if (operation === null) continue;
      const report = reportedView(await ports.latestReport(id));
      children.push({
        executionId: operation.record.operationId,
        pipelineName: cloudRunExecution(operation, report?.execution ?? null)
          .name,
      });
    }
    return children;
  };
}

/** The most runs under one root its cost view names. */
const CLOUD_RUN_COST_CHILDREN_MAX = 200;

/** The runs under a root run, from the run records. */
export const readCloudRunChildren = cloudRunChildrenReader({
  descendants: async (rootOperationId) => {
    const { prisma } = await import('@/lib/prisma');
    const { WEB_CORE_PIPELINE_RUN_KIND } = await import('./run-records');
    const rootId = rootOperationId.toLowerCase();
    const rows = await prisma.webCoreOperation.findMany({
      where: {
        rootExternalId: rootId,
        externalId: { not: rootId },
        kind: WEB_CORE_PIPELINE_RUN_KIND,
      },
      select: { externalId: true },
      orderBy: { id: 'asc' },
      take: CLOUD_RUN_COST_CHILDREN_MAX,
    });
    return rows.map((row) => row.externalId.toLowerCase());
  },
  getRun: async (operationId) =>
    (await import('./run-records')).getWebCoreOperation(operationId),
  latestReport: async (operationId) =>
    (await import('./run-records')).latestWebCoreRunReport(operationId),
});

/**
 * Records a run sandbox the run supervisor created (CAN-6881): the sandbox
 * settlement sweep bills a sandbox it finds here to the run. Keyed by the
 * sandbox, so a create a retry replays records it once; deleted with the run.
 */
export async function recordCloudRunSandbox(input: {
  readonly operationId: string;
  readonly incarnation: number;
  readonly coreSandboxId: string;
}): Promise<void> {
  const { prisma } = await import('@/lib/prisma');
  const run = await prisma.webCoreOperation.findUnique({
    where: { externalId: input.operationId.toLowerCase() },
    select: { id: true },
  });
  if (run === null) throw new Error('The run is gone.');
  await prisma.webCoreCloudRunSandbox.upsert({
    where: { coreSandboxId: input.coreSandboxId.toLowerCase() },
    create: {
      coreSandboxId: input.coreSandboxId.toLowerCase(),
      operationId: run.id,
      incarnation: input.incarnation,
    },
    update: {},
  });
}

const PRODUCTION_DEPS: CloudRunCostDeps = {
  enabled: cloudPipelineRunsEnabled,
  run: async (session, executionId) => {
    const { webCoreCloudRunReads } =
      await import('@/lib/web-core/cloud-run-reads');
    return (await webCoreCloudRunReads()).get(session, {
      executionId,
      detail: true,
    });
  },
  ledger: readCloudRunLedger,
  children: readCloudRunChildren,
};

export const WEB_CORE_CLOUD_RUN_COST_OPERATIONS = {
  'core.cost.cloudRun.get': defineWebCoreOperation(
    'core.cost.cloudRun.get',
    CORE_COST_CLOUD_RUN_QUERY_DEFINITIONS['core.cost.cloudRun.get'],
    ({ session, params }) =>
      getWebCoreCloudRunCost(session, params, PRODUCTION_DEPS),
    cloudPipelineRunsEnabled,
  ),
};
