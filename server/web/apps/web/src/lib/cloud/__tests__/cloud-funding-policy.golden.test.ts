// Golden: one funding policy for cloud chats, and the own-key compute
// allowance. A user with credits is billed exactly as before; a 0-credit
// Personal account on its own usable key or gateway gets sandbox compute up
// to the monthly cap, recorded once per settlement delta and never as a
// debit; everything else stays a refusal or a credits charge.
import { Prisma } from '../../../../generated/client';

const USER_ID = 7;
const PERSONAL_ORG = '33333333-3333-4333-8333-333333333333';
const ORG = '00000000-0000-4000-8000-00000000000a';
const ORG_ID = 42;
const PERSONAL_SANDBOX = '11111111-1111-4111-8111-111111111111';
const SECOND_SANDBOX = '44444444-4444-4444-8444-444444444444';
const ORG_SANDBOX = '22222222-2222-4222-8222-222222222222';
const RUN_SANDBOX = '55555555-5555-4555-8555-555555555555';
const GENERATION = '66666666-6666-4666-8666-666666666666';
const TWINS = [
  {
    provider: 'anthropic',
    providerModelId: 'claude-x-1',
    hostedGatewayId: 'anthropic/claude-x',
    label: 'Claude X',
    contextWindow: 200000,
    harness: 'claude',
    thinkingLevels: [],
  },
  {
    provider: 'openai',
    providerModelId: 'gpt-x',
    hostedGatewayId: 'openai/gpt-x',
    label: 'GPT X',
    contextWindow: 200000,
    harness: 'codex',
    thinkingLevels: [],
  },
];

interface Debit {
  readonly amountCredits: Prisma.Decimal;
  readonly metadata: Record<string, unknown>;
}
interface SandboxUsage {
  readonly coreSandboxId: string;
  readonly runningDurationMs: bigint;
  readonly costUsd: string;
}
type Row = Record<string, unknown> & { id: number };

const mockDebits: Debit[] = [];
const mockSettlements = new Map<string, Row>();
const mockUsage = new Map<string, { cost: Prisma.Decimal; ms: bigint }>();
const mockUsageSql: string[] = [];
const mockReads: string[] = [];
let mockSandboxes: SandboxUsage[];
let mockBalance: number;
let mockAllowanceOn: boolean;
let mockKeysFlagOn: boolean;
let mockKeys: Partial<Record<'anthropic' | 'openai', 'saved' | 'rejected'>>;
let mockGatewayKey: boolean;
let mockOrgPoolEligible: boolean;

const usageKey = (userId: number, periodStart: Date) =>
  `${userId}:${periodStart.toISOString()}`;

function mockMatches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([field, expected]) => {
    const actual = row[field];
    if (expected === null) return actual === null || actual === undefined;
    if (typeof expected === 'bigint') return actual === expected;
    if (Prisma.Decimal.isDecimal(expected))
      return Prisma.Decimal.isDecimal(actual) && actual.eq(expected);
    return actual === expected;
  });
}

jest.mock('@/lib/prisma', () => {
  const prisma = {
    cloudAccount: {
      findMany: async () => [
        { id: 1, userId: USER_ID, coreContextAccountId: 'core-account' },
      ],
      updateMany: async () => ({ count: 1 }),
      findUnique: async () => null,
    },
    cloudSandboxSettlement: {
      findMany: async () => [...mockSettlements.values()],
      upsert: async (args: {
        where: {
          coreSandboxId_billingGenerationId: { coreSandboxId: string };
        };
        create: Record<string, unknown>;
      }) => {
        const key = args.where.coreSandboxId_billingGenerationId.coreSandboxId;
        const row = mockSettlements.get(key) ?? {
          id: mockSettlements.size + 1,
          ...args.create,
          pendingChargeId: null,
          pendingChargeCredits: null,
          pendingChargeMetadata: null,
          costUnavailableAt: null,
          lastRegressionAt: null,
          lastSettledAt: null,
        };
        mockSettlements.set(key, row);
        return row;
      },
      // The watermark compare-and-set, as Postgres applies it.
      updateMany: async (args: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        const row = [...mockSettlements.values()].find((candidate) =>
          mockMatches(candidate, args.where),
        );
        if (row === undefined) return { count: 0 };
        Object.assign(row, args.data);
        return { count: 1 };
      },
    },
    webCoreCloudRunSandbox: {
      findUnique: async (args: { where: { coreSandboxId: string } }) =>
        args.where.coreSandboxId === RUN_SANDBOX
          ? {
              incarnation: 1,
              operation: {
                externalId: 'run-1',
                ownerKind: 'user',
                ownerId: 'person',
              },
            }
          : null,
    },
    organization: { findFirst: async () => null },
    cloudWorkspace: {
      findFirst: async (args: { where: { coreSandboxId: string } }) =>
        args.where.coreSandboxId === ORG_SANDBOX
          ? {
              externalId: 'workspace-org',
              ownerOrganization: { id: ORG_ID, externalId: ORG },
            }
          : args.where.coreSandboxId === RUN_SANDBOX
            ? null
            : { externalId: 'workspace-personal', ownerOrganization: null },
    },
    cloudWorktree: { findFirst: async () => null },
    cloudWorktreeRepository: { findMany: async () => [] },
    user: {
      findUnique: async () => {
        mockReads.push('user');
        return { id: USER_ID, email: 'p@example.test', externalId: 'person' };
      },
    },
    cloudOwnKeyComputeUsage: {
      findUnique: async (args: {
        where: { userId_periodStart: { userId: number; periodStart: Date } };
      }) => {
        mockReads.push('usage');
        const { userId, periodStart } = args.where.userId_periodStart;
        const row = mockUsage.get(usageKey(userId, periodStart));
        return row === undefined ? null : { usedCostUsd: row.cost };
      },
    },
    // An additive upsert: concurrent deltas add, never overwrite.
    $executeRaw: async (
      strings: TemplateStringsArray,
      userId: number,
      periodStart: Date,
      cost: Prisma.Decimal,
      ms: bigint,
    ) => {
      mockUsageSql.push(strings.join('?'));
      const key = usageKey(userId, periodStart);
      const current = mockUsage.get(key) ?? {
        cost: new Prisma.Decimal(0),
        ms: BigInt(0),
      };
      mockUsage.set(key, {
        cost: current.cost.plus(cost),
        ms: current.ms + ms,
      });
      return 1;
    },
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(prisma),
  };
  return { prisma };
});
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/agentic-core/config', () => ({
  getSandboxSpendMarkup: () => 1,
}));
jest.mock('@/lib/agentic-core/core-facade', () => ({
  CoreApiError: class extends Error {},
  getCoreFacade: () => ({
    listSandboxUsage: async () =>
      mockSandboxes.map((sandbox) => ({
        coreSandboxId: sandbox.coreSandboxId,
        status: 'STOPPED',
        billingGenerationId: GENERATION,
        usageStatus: 'FINALIZED',
        activeCpuUsageMs: sandbox.runningDurationMs,
        runningDurationMs: sandbox.runningDurationMs,
        networkIngressBytes: BigInt(0),
        networkEgressBytes: BigInt(0),
        costUsd: sandbox.costUsd,
      })),
  }),
}));
jest.mock('@/lib/llm-proxy/billing-source', () => ({
  ...jest.requireActual('@/lib/llm-proxy/billing-source'),
  resolveScopedOrgPool: async (organization: { id: number } | null) =>
    organization === null
      ? { status: 'wallet-only' }
      : mockOrgPoolEligible
        ? { status: 'eligible', organizationId: organization.id }
        : { status: 'ineligible' },
}));
jest.mock('@/lib/billing/ledger-service', () => ({
  ...jest.requireActual('@/lib/billing/ledger-service'),
  getSpendableBalance: async () => mockBalance,
}));
jest.mock('@/lib/billing/debit-with-org-fallback', () => ({
  DebitWithOrgFallbackError: class extends Error {},
  debitWithOrgFallback: async (request: Debit) => {
    mockDebits.push(request);
    return { idempotent: false };
  },
}));
jest.mock('@/lib/feature-flags/ai-gateway', () => ({
  isOwnKeyComputeAllowanceEnabled: async () => mockAllowanceOn,
  isCloudProviderKeysEnabled: async () => mockKeysFlagOn,
  isCloudAiGatewayEnabled: async () => true,
  isAiGatewaySettingsEnabled: async () => true,
}));
jest.mock('@/lib/model-provider-keys/provider-key-service', () => ({
  // Saved, not-rejected keys, read without decrypting.
  readSavedProviderKeys: async () => {
    mockReads.push('keys');
    // As the service does: with the provider-keys flag off, no key counts.
    if (!mockKeysFlagOn) return [];
    return (['anthropic', 'openai'] as const)
      .filter((provider) => mockKeys[provider] === 'saved')
      .map((provider) => ({ provider, modelIds: [], modelsListed: false }));
  },
}));
jest.mock('@/lib/model-gateway/cloud-key', () => ({
  resolveCloudGatewayKey: async () =>
    mockGatewayKey
      ? { ok: true, apiKey: 'g', baseUrl: 'https://g', keyRevision: '1:1' }
      : { ok: false, reason: 'no_key' },
}));
jest.mock('@/lib/model-gateway/service', () => ({
  resolvePersonalGatewayScope: async () => ({ externalId: PERSONAL_ORG }),
}));
// The sandbox wake's other guards; only its funding check is under test.
jest.mock('@/lib/cloud/cloud-work-owner', () => ({
  assertCloudWorkOwner: async () => null,
}));
jest.mock('@/lib/cloud/cloud-worktree-chat-continuation', () => ({
  ensureCurrentWorktreeChatSession: async () => undefined,
}));
jest.mock('@/lib/cloud/cloud-execution-guard', () => ({
  assertCloudExecutionBinding: () => undefined,
  assertCloudExecutionTarget: () => undefined,
  cloudExecutionTargetRefusal: () => null,
  staleChatBindingError: () => new Error('stale'),
}));
jest.mock('@/lib/cloud/cloud-provider-key-models', () => ({
  loadProviderKeyTwins: async () => TWINS,
}));

// eslint-disable-next-line import/first
import { usdFromCredits } from '@/lib/billing/ledger-service';
// eslint-disable-next-line import/first
import {
  CloudBillingError,
  CloudOwnKeyLimitError,
} from '@/lib/cloud/cloud-billing';
// eslint-disable-next-line import/first
import {
  assertCloudFunding,
  decideCloudFunding,
  ownKeyComputeCapUsd,
  utcMonthStart,
  type CloudFundingNeed,
} from '@/lib/cloud/cloud-funding-policy';
// eslint-disable-next-line import/first
import { byokModelGatewayId } from '@/lib/model-gateway/cloud-model-id';
// eslint-disable-next-line import/first
import { runSandboxSettlementSweep } from '@/lib/cloud/sandbox-settlement';
// eslint-disable-next-line import/first
import { wakeSpendabilityFailure } from '@/lib/cloud/cloud-session-sandbox-access';
// eslint-disable-next-line import/first
import { recordOwnKeyComputeUsage } from '@/lib/cloud/cloud-funding-policy';
// eslint-disable-next-line import/first
import { prisma } from '@/lib/prisma';

const ANTHROPIC_MODEL = byokModelGatewayId({
  userId: USER_ID,
  hostedGatewayId: 'anthropic/claude-x',
});
const OPENAI_MODEL = byokModelGatewayId({
  userId: USER_ID,
  hostedGatewayId: 'openai/gpt-x',
});
const model = (id: string | undefined): CloudFundingNeed => ({
  kind: 'model',
  modelGatewayId: async () => id,
});
const COMPUTE: CloudFundingNeed = { kind: 'compute' };
const NOV = new Date('2026-11-20T12:00:00.000Z');
const ORG_OWNER = { id: ORG_ID, externalId: ORG };

function setUsage(usd: string, at = NOV): void {
  mockUsage.set(usageKey(USER_ID, utcMonthStart(at)), {
    cost: new Prisma.Decimal(usd),
    ms: BigInt(0),
  });
}

const decide = (need: CloudFundingNeed, ownerOrganization = null) =>
  decideCloudFunding({ userId: USER_ID, ownerOrganization, need });

beforeEach(() => {
  jest.useFakeTimers({ now: NOV, doNotFake: ['nextTick', 'setImmediate'] });
  mockDebits.length = 0;
  mockSettlements.clear();
  mockUsage.clear();
  mockUsageSql.length = 0;
  mockReads.length = 0;
  mockSandboxes = [];
  mockBalance = 0;
  mockAllowanceOn = true;
  mockKeysFlagOn = true;
  mockKeys = { anthropic: 'saved' };
  mockGatewayKey = false;
  mockOrgPoolEligible = false;
  process.env.CLOUD_OWN_KEY_COMPUTE_USD_PER_MONTH = '5';
});
afterEach(() => {
  jest.useRealTimers();
});

describe('funding decisions', () => {
  it('funds a user with credits exactly as before, with no allowance reads', async () => {
    mockBalance = 12;
    for (const need of [model(undefined), model(ANTHROPIC_MODEL), COMPUTE])
      expect(await decide(need)).toEqual({ funded: true, payer: 'credits' });
    mockBalance = 0;
    mockOrgPoolEligible = true;
    expect(
      await decideCloudFunding({
        userId: USER_ID,
        ownerOrganization: ORG_OWNER,
        need: COMPUTE,
      }),
    ).toEqual({ funded: true, payer: 'credits' });
    expect(mockReads).toEqual([]);
  });

  it('refuses as today with the allowance off, or with no usable key', async () => {
    mockAllowanceOn = false;
    for (const need of [model(ANTHROPIC_MODEL), COMPUTE])
      expect(await decide(need)).toEqual({
        funded: false,
        reason: 'insufficient_credits',
      });
    mockAllowanceOn = true;
    mockKeys = {};
    for (const need of [model(ANTHROPIC_MODEL), COMPUTE])
      await expect(
        assertCloudFunding({ userId: USER_ID, ownerOrganization: null, need }),
      ).rejects.toMatchObject({ code: 'INSUFFICIENT_CREDITS' });
  });

  it('refuses an AI Credits model at 0 even with a key and the allowance', async () => {
    expect(await decide(model(undefined))).toEqual({
      funded: false,
      reason: 'insufficient_credits',
    });
    expect(mockReads).toEqual([]);
  });

  it('funds own-key turns and compute under the cap, and refuses at and over it', async () => {
    setUsage('4.99');
    expect(await decide(model(ANTHROPIC_MODEL))).toEqual({
      funded: true,
      payer: 'own-key-allowance',
    });
    expect(await decide(COMPUTE)).toEqual({
      funded: true,
      payer: 'own-key-allowance',
    });
    for (const used of ['5', '6.5']) {
      setUsage(used);
      expect(await decide(model(ANTHROPIC_MODEL))).toEqual({
        funded: false,
        reason: 'own_key_compute_limit',
        resetsAt: new Date('2026-12-01T00:00:00.000Z'),
      });
    }
    const refusal = await assertCloudFunding({
      userId: USER_ID,
      ownerOrganization: null,
      need: COMPUTE,
    }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(CloudOwnKeyLimitError);
    expect(refusal).toBeInstanceOf(CloudBillingError);
    expect(refusal).toMatchObject({
      code: 'OWN_KEY_COMPUTE_LIMIT',
      resetsAt: new Date('2026-12-01T00:00:00.000Z'),
    });
  });

  it('counts only the source for the route: a rejected key, or the other provider, funds nothing', async () => {
    expect(await decide(model(OPENAI_MODEL))).toEqual({
      funded: false,
      reason: 'insufficient_credits',
    });
    mockKeys = { anthropic: 'rejected' };
    expect(await decide(model(ANTHROPIC_MODEL))).toEqual({
      funded: false,
      reason: 'insufficient_credits',
    });
    expect(await decide(COMPUTE)).toEqual({
      funded: false,
      reason: 'insufficient_credits',
    });
    // A gateway model needs the gateway's cloud key, and it alone funds it.
    mockGatewayKey = true;
    expect(
      await decide(model('byog/0123456789abcdef0123456789abcdef')),
    ).toEqual({ funded: true, payer: 'own-key-allowance' });
  });

  it('refuses an organization owner and a cloud run even with a personal key', async () => {
    expect(
      await decideCloudFunding({
        userId: USER_ID,
        ownerOrganization: ORG_OWNER,
        need: model(ANTHROPIC_MODEL),
      }),
    ).toEqual({ funded: false, reason: 'insufficient_credits' });
    expect(
      await decideCloudFunding({
        userId: USER_ID,
        ownerOrganization: null,
        need: COMPUTE,
        cloudRun: true,
      }),
    ).toEqual({ funded: false, reason: 'insufficient_credits' });
  });

  it('with both new flags off, a 0-credit account is refused exactly as before', async () => {
    mockAllowanceOn = false;
    mockKeysFlagOn = false;
    for (const need of [model(undefined), model(ANTHROPIC_MODEL), COMPUTE])
      expect(await decide(need)).toEqual({
        funded: false,
        reason: 'insufficient_credits',
      });
    await expect(
      assertCloudFunding({
        userId: USER_ID,
        ownerOrganization: null,
        need: COMPUTE,
      }),
    ).rejects.toBeInstanceOf(CloudBillingError);
    // No usage is read, so nothing about the allowance can leak through.
    expect(mockReads).not.toContain('usage');
    mockBalance = 3;
    expect(await decide(COMPUTE)).toEqual({ funded: true, payer: 'credits' });
  });

  it('a sandbox wake funds credit users as before and never admits a 0-credit cloud run', async () => {
    // A Personal chat's wake at 0 credits on its own key: the allowance.
    expect(
      await wakeSpendabilityFailure(USER_ID, { ownerOrganization: null }),
    ).toBeNull();
    // A cloud run's wake for the same owner is refused: settlement would
    // debit credits for it, so admitting it would overdraw the wallet.
    const refused = await wakeSpendabilityFailure(
      USER_ID,
      { ownerOrganization: null },
      { cloudRun: true },
    );
    expect(refused?.status).toBe(402);
    // With credits, both wake as they always did.
    mockBalance = 4;
    mockReads.length = 0;
    expect(
      await wakeSpendabilityFailure(
        USER_ID,
        { ownerOrganization: null },
        { cloudRun: true },
      ),
    ).toBeNull();
    expect(mockReads).not.toContain('usage');
  });

  it('fails closed on a missing, invalid, zero or negative cap', async () => {
    for (const cap of [undefined, '', 'five', '0', '-3', '1e3']) {
      if (cap === undefined)
        delete process.env.CLOUD_OWN_KEY_COMPUTE_USD_PER_MONTH;
      else process.env.CLOUD_OWN_KEY_COMPUTE_USD_PER_MONTH = cap;
      expect(ownKeyComputeCapUsd().toNumber()).toBe(0);
      expect(await decide(COMPUTE)).toEqual({
        funded: false,
        reason: 'insufficient_credits',
      });
    }
  });
});

describe('sandbox settlement', () => {
  const sweep = async (...sandboxes: SandboxUsage[]) => {
    mockSandboxes = sandboxes;
    const result = await runSandboxSettlementSweep();
    expect(result.failedAccounts).toBe(0);
    return result;
  };
  const usageOf = (at = NOV) =>
    mockUsage.get(usageKey(USER_ID, utcMonthStart(at)));
  const sandbox = (
    coreSandboxId: string,
    costUsd: string,
    runningMinutes: number,
  ): SandboxUsage => ({
    coreSandboxId,
    costUsd,
    runningDurationMs: BigInt(runningMinutes * 60_000),
  });

  it('records allowance usage with no debit, exactly once under a replayed sweep', async () => {
    await sweep(sandbox(PERSONAL_SANDBOX, '0.25', 10));
    expect(mockDebits).toEqual([]);
    expect(usageOf()?.cost.toNumber()).toBeCloseTo(0.25, 6);
    expect(usageOf()?.ms).toBe(BigInt(600_000));
    // The same finalized usage again: the compare-and-set records nothing.
    await sweep(sandbox(PERSONAL_SANDBOX, '0.25', 10));
    expect(usageOf()?.cost.toNumber()).toBeCloseTo(0.25, 6);
    expect(mockDebits).toEqual([]);
    // An additive upsert, so concurrent deltas (and a month's first insert)
    // never lose an update.
    for (const sql of mockUsageSql) {
      expect(sql).toMatch(/ON CONFLICT \(user_id, period_start\) DO UPDATE/);
      expect(sql).toMatch(/used_cost_usd \+ EXCLUDED\.used_cost_usd/);
    }
  });

  it('records the same amount a credits user is debited', async () => {
    mockBalance = 10;
    await sweep(sandbox(PERSONAL_SANDBOX, '0.3', 5));
    expect(mockDebits).toHaveLength(1);
    expect(usageOf()).toBeUndefined();
    const debited = usdFromCredits(mockDebits[0].amountCredits);

    mockSettlements.clear();
    mockBalance = 0;
    await sweep(sandbox(PERSONAL_SANDBOX, '0.3', 5));
    expect(usageOf()?.cost.toFixed(8)).toBe(debited.toFixed(8));
  });

  it('records two sandboxes settling together in one month row', async () => {
    await sweep(
      sandbox(PERSONAL_SANDBOX, '0.1', 1),
      sandbox(SECOND_SANDBOX, '0.2', 2),
    );
    expect(mockDebits).toEqual([]);
    expect(usageOf()?.cost.toNumber()).toBeCloseTo(0.3, 6);
    expect(usageOf()?.ms).toBe(BigInt(180_000));
  });

  it('two deltas recorded at once on a month with no row both count', async () => {
    const settledAt = new Date('2026-11-01T00:00:01.000Z');
    await Promise.all([
      recordOwnKeyComputeUsage(prisma, {
        userId: USER_ID,
        settledAt,
        costUsd: new Prisma.Decimal('0.2'),
        runningMs: BigInt(1000),
      }),
      recordOwnKeyComputeUsage(prisma, {
        userId: USER_ID,
        settledAt,
        costUsd: new Prisma.Decimal('0.3'),
        runningMs: BigInt(2000),
      }),
    ]);
    const row = mockUsage.get(usageKey(USER_ID, utcMonthStart(settledAt)));
    expect(row?.cost.toNumber()).toBeCloseTo(0.5, 6);
    expect(row?.ms).toBe(BigInt(3000));
    // One statement each, resolved in the database, not read-then-write.
    expect(mockUsageSql).toHaveLength(2);
    for (const sql of mockUsageSql)
      expect(sql).toMatch(/ON CONFLICT \(user_id, period_start\) DO UPDATE/);
  });

  it('attributes a delta to the UTC month it settles in', async () => {
    const lastMinute = new Date('2026-11-30T23:59:00.000Z');
    jest.setSystemTime(lastMinute);
    await sweep(sandbox(PERSONAL_SANDBOX, '0.1', 1));
    const firstMinute = new Date('2026-12-01T00:01:00.000Z');
    jest.setSystemTime(firstMinute);
    await sweep(sandbox(PERSONAL_SANDBOX, '0.4', 3));
    expect(usageOf(lastMinute)?.cost.toNumber()).toBeCloseTo(0.1, 6);
    expect(usageOf(firstMinute)?.cost.toNumber()).toBeCloseTo(0.3, 6);
    setUsage('5', firstMinute);
    expect(await decide(COMPUTE)).toEqual({
      funded: false,
      reason: 'own_key_compute_limit',
      resetsAt: new Date('2027-01-01T00:00:00.000Z'),
    });
  });

  it('debits credits for the next delta once the key is removed', async () => {
    await sweep(sandbox(PERSONAL_SANDBOX, '0.1', 1));
    expect(mockDebits).toEqual([]);
    mockKeys = {};
    await sweep(sandbox(PERSONAL_SANDBOX, '0.3', 2));
    expect(mockDebits).toHaveLength(1);
    expect(usageOf()?.cost.toNumber()).toBeCloseTo(0.1, 6);
  });

  it('debits credits past the cap', async () => {
    setUsage('5');
    await sweep(sandbox(PERSONAL_SANDBOX, '0.1', 1));
    expect(mockDebits).toHaveLength(1);
    expect(usageOf()?.cost.toNumber()).toBe(5);
  });

  it('always debits cloud-run and organization sandboxes', async () => {
    await sweep(sandbox(RUN_SANDBOX, '0.1', 1), sandbox(ORG_SANDBOX, '0.2', 1));
    expect(
      mockDebits.map((debit) => debit.metadata.coreSandboxId).sort(),
    ).toEqual([ORG_SANDBOX, RUN_SANDBOX].sort());
    expect(usageOf()).toBeUndefined();
  });
});
