import { Prisma } from '../../../../generated/client';

const ORG = '00000000-0000-4000-8000-00000000000a';

const mockLimits = new Map<string, Record<string, unknown>>();
const mockAudits: string[] = [];
let mockClaimRows: unknown[] = [];

jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/prisma', () => {
  interface Key {
    ownerKind: string;
    ownerId: string;
  }
  interface Where {
    ownerKind_ownerId: Key;
  }
  const keyOf = (key: Key) => `${key.ownerKind}:${key.ownerId}`;
  const stored = (change: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(change)
        .filter(([, value]) => value !== undefined)
        .map(([name, value]) => [
          name,
          typeof value === 'number' && !name.endsWith('Vcpus')
            ? new Prisma.Decimal(value)
            : value,
        ]),
    );
  const db = {
    cloudRunOwnerLimit: {
      findUnique: async ({ where }: { where: Where }) =>
        mockLimits.get(keyOf(where.ownerKind_ownerId)) ?? null,
      upsert: async (args: {
        where: Where;
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const key = keyOf(args.where.ownerKind_ownerId);
        const before = mockLimits.get(key);
        const next = {
          spendCapCredits: null,
          sandboxHoursCap: null,
          defaultVcpus: null,
          maxVcpus: null,
          ...before,
          ...stored(before === undefined ? args.create : args.update),
          updatedAt: new Date(0),
        };
        mockLimits.set(key, next);
        return next;
      },
      deleteMany: async ({ where }: { where: Key }) => ({
        count: mockLimits.delete(keyOf(where)) ? 1 : 0,
      }),
    },
    adminAuditEvent: {
      create: async ({ data }: { data: { action: string } }) => {
        mockAudits.push(data.action);
        return {};
      },
    },
    organization: { findUnique: async () => ({ id: 42 }) },
    user: { findUnique: async () => ({ id: 7 }) },
    $queryRaw: async () => mockClaimRows,
  };
  return {
    prisma: {
      ...db,
      $transaction: async (run: (tx: typeof db) => Promise<unknown>) => run(db),
    },
  };
});

import { resolvePipelineSandboxSize } from '@canopy/pipeline-interop/sandbox-size';
import {
  adminCloudRunLimitsBodySchema,
  type AdminCloudRunAccount,
} from '@/lib/admin/cloud-runs-schemas';
import {
  clearAdminCloudRunLimits,
  getAdminCloudRunLimits,
  setAdminCloudRunLimits,
} from '@/lib/admin/cloud-runs-service';
import type { AdminPrincipal } from '@/lib/admin/require-admin';
import {
  cloudRunOwnerSandboxLimits,
  createCloudRunBudgetReads,
} from '../cloud-run-limits';
import { PRISMA_CLOUD_RUN_SUPERVISION_STORE } from '../cloud-run-supervision-store';

const OWNER = { kind: 'organization' as const, id: ORG };
const ACCOUNT: AdminCloudRunAccount = OWNER;
const ADMIN: AdminPrincipal = {
  id: 1,
  externalId: 'admin-1',
  isServiceAccount: true,
  via: 'service_key',
} as never;

const set = (limits: Record<string, number | null>) =>
  setAdminCloudRunLimits(
    ACCOUNT,
    adminCloudRunLimitsBodySchema.parse({ ...limits, reason: 'Asked for it' }),
    ADMIN,
  );

const saved = process.env;
beforeEach(() => {
  mockLimits.clear();
  mockAudits.length = 0;
  process.env = { ...saved };
  delete process.env.CLOUD_RUN_DEFAULT_SPEND_CAP_CREDITS;
  delete process.env.CLOUD_RUN_DEFAULT_SANDBOX_HOURS_CAP;
});
afterAll(() => {
  process.env = saved;
});

describe('an account’s cloud run limits', () => {
  it('are the standard ones until support changes, merges or clears them, each audited', async () => {
    const standard = {
      spendCapCredits: 100,
      sandboxHoursCap: 8,
      defaultVcpus: null,
      maxVcpus: null,
    };
    expect(await getAdminCloudRunLimits(ACCOUNT)).toMatchObject({
      override: null,
      effective: standard,
    });
    expect(
      (await set({ spendCapCredits: 500, sandboxHoursCap: 24 })).effective,
    ).toEqual({ ...standard, spendCapCredits: 500, sandboxHoursCap: 24 });
    expect(await set({ sandboxHoursCap: null, maxVcpus: 2 })).toMatchObject({
      effective: { ...standard, spendCapCredits: 500, maxVcpus: 2 },
      override: { sandboxHoursCap: null, reason: 'Asked for it' },
    });
    expect(
      await clearAdminCloudRunLimits(ACCOUNT, { reason: 'Done' }, ADMIN),
    ).toMatchObject({ override: null, effective: standard });
    expect(mockAudits).toEqual(Array(3).fill('cloud_runs.limits'));
  });

  it('take the server’s configured standard, unless it is not a positive number', async () => {
    process.env.CLOUD_RUN_DEFAULT_SPEND_CAP_CREDITS = '250';
    process.env.CLOUD_RUN_DEFAULT_SANDBOX_HOURS_CAP = '0';
    expect((await getAdminCloudRunLimits(ACCOUNT)).defaults).toEqual({
      spendCapCredits: 250,
      sandboxHoursCap: 8,
    });
  });

  it.each([
    ['nothing', {}],
    ['a cap of zero credits', { spendCapCredits: 0 }],
    ['a sandbox size that does not exist', { maxVcpus: 3 }],
  ])('cannot be set to %s', (_what, limits) => {
    expect(
      adminCloudRunLimitsBodySchema.safeParse({ ...limits, reason: 'Odd' })
        .success,
    ).toBe(false);
  });

  it('size its runs’ sandboxes, and hold a workflow that asks for more', async () => {
    expect(await cloudRunOwnerSandboxLimits(OWNER)).toBeNull();
    await set({ defaultVcpus: 4, maxVcpus: 4 });
    const limits = await cloudRunOwnerSandboxLimits(OWNER);
    expect(
      resolvePipelineSandboxSize({ scope: 'global', limits }),
    ).toMatchObject({ vcpus: 4, source: 'organization_default' });
    expect(
      resolvePipelineSandboxSize({
        scope: 'worktree',
        hint: { vcpus: 8 },
        limits,
      }),
    ).toMatchObject({ vcpus: 4, source: 'organization_max' });
  });
});

describe('what a run has left to spend', () => {
  function run(start: { cap: number; ceiling: number; sessionSpent: number }) {
    const state = { ...start, spent: 10, now: 0, databaseDown: false };
    const raises: number[] = [];
    const budget = createCloudRunBudgetReads({
      owner: async (operationId) => (operationId === 'gone' ? null : OWNER),
      spent: async () => state.spent,
      override: async () => ({
        spendCapCredits: state.cap,
        sandboxHoursCap: null,
        defaultVcpus: null,
        maxVcpus: null,
      }),
      session: async () => ({
        spentCredits: state.sessionSpent,
        ceilingCredits: state.ceiling,
        reservationCredits: 1,
      }),
      raiseSessionCeiling: async (_operationId, ceiling) => {
        if (state.databaseDown) throw new Error('database unavailable');
        raises.push(ceiling);
        state.ceiling = ceiling;
      },
      now: () => state.now,
      ttlMs: 30_000,
    });
    return { state, raises, budget };
  }

  it('is read again every 30 seconds or when asked, and is nothing for a run that is gone', async () => {
    const { state, budget } = run({ cap: 40, ceiling: 40, sessionSpent: 0 });
    expect(await budget.read('run-1')).toEqual({
      spentCredits: 10,
      spendCapCredits: 40,
      sandboxHoursCap: 8,
      session: { spentCredits: 0, exhausted: false },
    });
    state.spent = 39;
    state.now = 29_999;
    expect((await budget.read('run-1'))?.spentCredits).toBe(10);
    expect((await budget.read('run-1', { fresh: true }))?.spentCredits).toBe(
      39,
    );
    state.spent = 40;
    state.now = 59_999;
    expect((await budget.read('run-1'))?.spentCredits).toBe(40);
    expect(await budget.read('gone')).toBeNull();
  });

  it.each([
    [39, false],
    [39.5, true],
  ])(
    'is exhausted once the next request no longer fits (%s of 40 spent)',
    async (sessionSpent, exhausted) => {
      const { budget, raises } = run({ cap: 40, ceiling: 40, sessionSpent });
      expect((await budget.read('run-1'))?.session).toEqual({
        spentCredits: sessionSpent,
        exhausted,
      });
      expect(raises).toEqual([]);
    },
  );

  it('grows for a live run when support raises its cap, and never shrinks', async () => {
    const { state, raises, budget } = run({
      cap: 200,
      ceiling: 40,
      sessionSpent: 39.5,
    });
    const read = () => budget.read('run-1', { fresh: true, floorCredits: 5 });
    state.databaseDown = true;
    expect((await read())?.session?.exhausted).toBe(true);
    state.databaseDown = false;
    expect((await read())?.session?.exhausted).toBe(false);
    state.cap = 20;
    expect((await read())?.session?.exhausted).toBe(false);
    expect(raises).toEqual([205]);
  });
});

describe('a run saved by an earlier version', () => {
  const NOW = new Date('2026-11-15T00:00:00.000Z');
  const release = {
    intent: 'end',
    saved: false,
    cancelSent: false,
    kept: true,
    incarnationEnded: true,
    sandboxDeleted: true,
    failReason: 'sandbox_refused',
    reported: null,
  };

  async function claimed(sandboxId: string | null, state: object) {
    mockClaimRows = [
      {
        id: 1,
        operation_external_id: 'run-1',
        phase: 'RUNNING',
        incarnation: 1,
        incarnation_id: 'run-1.1',
        sandbox_id: sandboxId,
        process_id: null,
        state: {
          placement: null,
          sandboxRetried: false,
          launched: true,
          checkpointed: false,
          release: null,
          hostLossResumes: 0,
          providerResumes: 0,
          providerResumedAt: null,
          abandoned: 0,
          retry: null,
          leaseRenewAt: null,
          waitingSince: null,
          lastError: null,
          ...state,
        },
        wake_at: new Date(0),
        version: 3,
        claim_token: 'token',
      },
    ];
    const [claim] = await PRISMA_CLOUD_RUN_SUPERVISION_STORE.claim({
      workerId: 'worker-1',
      limit: 10,
      ttlMs: 60_000,
      now: NOW,
    });
    return claim?.supervision;
  }

  it.each([
    ['now when it has a sandbox', 'sbx-1', {}, NOW, 0],
    ['nothing without one', null, {}, null, 0],
    [
      'what it recorded, if it did',
      'sbx-1',
      { sandboxMs: 60_000, sandboxSince: null },
      null,
      60_000,
    ],
  ])(
    'counts its sandbox time from %s',
    async (_when, sandboxId, state, sandboxSince, sandboxMs) => {
      expect(await claimed(sandboxId, state)).toMatchObject({
        sandboxSince,
        sandboxMs,
        sessionCeilingCredits: null,
      });
    },
  );

  it.each([
    ['its reason', { failMessage: 'Uncommitted changes.' }],
    ['no reason', {}],
  ])('still opens when it was refused with %s', async (_what, said) => {
    expect(
      (await claimed(null, { release: { ...release, ...said } }))?.release,
    ).toMatchObject({ failMessage: null, ...said });
  });
});
