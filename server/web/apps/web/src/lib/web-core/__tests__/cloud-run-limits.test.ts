// A cloud run's limits (CAN-6881, cloud pipelines CP-52): the spend and
// sandbox-hours caps every run gets, an account's override of them and of its
// run sandbox size (CAN-6325's `sandboxLimits`), the run supervisor's budget
// reads, and the admin API that sets them.

import { Prisma } from '../../../../generated/client';

const ORG = '00000000-0000-4000-8000-00000000000a';

interface LimitRow {
  ownerKind: string;
  ownerId: string;
  spendCapCredits: Prisma.Decimal | null;
  sandboxHoursCap: Prisma.Decimal | null;
  defaultVcpus: number | null;
  maxVcpus: number | null;
  reason: string;
  updatedBy: string;
  updatedAt: Date;
}
const rows = new Map<string, LimitRow>();
const audits: Array<{ action: string; payload: unknown }> = [];
const keyOf = (where: {
  ownerKind_ownerId: { ownerKind: string; ownerId: string };
}): string =>
  `${where.ownerKind_ownerId.ownerKind}:${where.ownerKind_ownerId.ownerId}`;
const decimal = (value: unknown): Prisma.Decimal | null | undefined =>
  value === undefined
    ? undefined
    : value === null
      ? null
      : new Prisma.Decimal(String(value));

const limitTable = {
  findUnique: async (args: {
    where: { ownerKind_ownerId: { ownerKind: string; ownerId: string } };
  }) => rows.get(keyOf(args.where)) ?? null,
  upsert: async (args: {
    where: { ownerKind_ownerId: { ownerKind: string; ownerId: string } };
    create: Record<string, unknown>;
    update: Record<string, unknown>;
  }) => {
    const key = keyOf(args.where);
    const before = rows.get(key);
    const change = before === undefined ? args.create : args.update;
    const next: LimitRow = {
      ownerKind: args.where.ownerKind_ownerId.ownerKind,
      ownerId: args.where.ownerKind_ownerId.ownerId,
      spendCapCredits: before?.spendCapCredits ?? null,
      sandboxHoursCap: before?.sandboxHoursCap ?? null,
      defaultVcpus: before?.defaultVcpus ?? null,
      maxVcpus: before?.maxVcpus ?? null,
      reason: String(change.reason),
      updatedBy: String(change.updatedBy),
      updatedAt: new Date(Date.UTC(2026, 10, 14)),
    };
    const spend = decimal(change.spendCapCredits);
    if (spend !== undefined) next.spendCapCredits = spend;
    const hours = decimal(change.sandboxHoursCap);
    if (hours !== undefined) next.sandboxHoursCap = hours;
    if (change.defaultVcpus !== undefined)
      next.defaultVcpus =
        change.defaultVcpus === null ? null : Number(change.defaultVcpus);
    if (change.maxVcpus !== undefined)
      next.maxVcpus = change.maxVcpus === null ? null : Number(change.maxVcpus);
    rows.set(key, next);
    return next;
  },
  deleteMany: async (args: {
    where: { ownerKind: string; ownerId: string };
  }) => {
    const deleted = rows.delete(
      `${args.where.ownerKind}:${args.where.ownerId}`,
    );
    return { count: deleted ? 1 : 0 };
  },
};

/** What the supervision store's claim query returns. */
let claimRows: unknown[] = [];

jest.mock('@/lib/prisma', () => {
  // Read when called: the factory runs before the tables are made.
  const tx = {
    get cloudRunOwnerLimit() {
      return limitTable;
    },
    adminAuditEvent: {
      create: async (args: { data: { action: string; payload: unknown } }) => {
        audits.push({ action: args.data.action, payload: args.data.payload });
        return {};
      },
    },
  };
  return {
    prisma: {
      get cloudRunOwnerLimit() {
        return limitTable;
      },
      adminAuditEvent: tx.adminAuditEvent,
      organization: {
        findUnique: async (args: { where: { externalId: string } }) =>
          args.where.externalId === ORG ? { id: 42 } : null,
      },
      user: { findUnique: async () => ({ id: 7 }) },
      // The supervision store's claim query returns these rows.
      $queryRaw: async () => claimRows,
      $transaction: async (run: (client: typeof tx) => Promise<unknown>) =>
        run(tx),
    },
  };
});
jest.mock('@/lib/auth', () => ({}));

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
  CLOUD_RUN_DEFAULT_SANDBOX_HOURS_CAP,
  CLOUD_RUN_DEFAULT_SPEND_CAP_CREDITS,
  cloudRunLimitsOf,
  cloudRunOwnerSandboxLimits,
  createCloudRunBudgetReads,
} from '../cloud-run-limits';
import { PRISMA_CLOUD_RUN_SUPERVISION_STORE } from '../cloud-run-supervision-store';

const ORG_OWNER = { kind: 'organization' as const, id: ORG };
const ACCOUNT: AdminCloudRunAccount = { kind: 'organization', id: ORG };
const ADMIN: AdminPrincipal = {
  id: 1,
  externalId: 'admin-1',
  isServiceAccount: true,
  via: 'service_key',
} as never;

describe('cloud run limits (CAN-6881)', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    rows.clear();
    audits.length = 0;
    process.env = { ...saved };
    delete process.env.CLOUD_RUN_DEFAULT_SPEND_CAP_CREDITS;
    delete process.env.CLOUD_RUN_DEFAULT_SANDBOX_HOURS_CAP;
  });
  afterAll(() => {
    process.env = saved;
  });

  it('gives every run the configured caps, an account’s override over them, and ignores a configuration that is not a positive number', () => {
    expect(cloudRunLimitsOf(null)).toEqual({
      spendCapCredits: CLOUD_RUN_DEFAULT_SPEND_CAP_CREDITS,
      sandboxHoursCap: CLOUD_RUN_DEFAULT_SANDBOX_HOURS_CAP,
    });
    expect(CLOUD_RUN_DEFAULT_SPEND_CAP_CREDITS).toBe(100);
    expect(CLOUD_RUN_DEFAULT_SANDBOX_HOURS_CAP).toBe(8);
    process.env.CLOUD_RUN_DEFAULT_SPEND_CAP_CREDITS = '250';
    process.env.CLOUD_RUN_DEFAULT_SANDBOX_HOURS_CAP = '0';
    expect(cloudRunLimitsOf(null)).toEqual({
      spendCapCredits: 250,
      sandboxHoursCap: 8,
    });
    expect(
      cloudRunLimitsOf({
        spendCapCredits: 40,
        sandboxHoursCap: null,
        defaultVcpus: null,
        maxVcpus: null,
      }),
    ).toEqual({ spendCapCredits: 40, sandboxHoursCap: 8 });
  });

  it('answers the sandboxLimits port from an account’s override, so its runs start at its size', async () => {
    expect(await cloudRunOwnerSandboxLimits(ORG_OWNER)).toBeNull();
    await setAdminCloudRunLimits(
      ACCOUNT,
      adminCloudRunLimitsBodySchema.parse({
        defaultVcpus: 4,
        maxVcpus: 4,
        reason: 'Builds need more room',
      }),
      ADMIN,
    );
    const limits = await cloudRunOwnerSandboxLimits(ORG_OWNER);
    expect(limits).toEqual({ defaultVcpus: 4, maxVcpus: 4 });
    // A global run gets the organization's default; a hint above its
    // maximum is capped.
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

  it('sets, merges and clears an account’s override through the admin API, auditing each change', async () => {
    const set = await setAdminCloudRunLimits(
      ACCOUNT,
      adminCloudRunLimitsBodySchema.parse({
        spendCapCredits: 500,
        sandboxHoursCap: 24,
        reason: 'Nightly migrations',
      }),
      ADMIN,
    );
    expect(set.effective).toEqual({
      spendCapCredits: 500,
      sandboxHoursCap: 24,
      defaultVcpus: null,
      maxVcpus: null,
    });
    // An omitted field keeps what was set; a null puts the default back.
    const merged = await setAdminCloudRunLimits(
      ACCOUNT,
      adminCloudRunLimitsBodySchema.parse({
        sandboxHoursCap: null,
        maxVcpus: 2,
        reason: 'Back to the default hours',
      }),
      ADMIN,
    );
    expect(merged.effective).toEqual({
      spendCapCredits: 500,
      sandboxHoursCap: 8,
      defaultVcpus: null,
      maxVcpus: 2,
    });
    expect(merged.override).toMatchObject({
      spendCapCredits: 500,
      sandboxHoursCap: null,
      reason: 'Back to the default hours',
    });
    const cleared = await clearAdminCloudRunLimits(
      ACCOUNT,
      { reason: 'Done' },
      ADMIN,
    );
    expect(cleared.override).toBeNull();
    expect(cleared.effective.spendCapCredits).toBe(100);
    expect((await getAdminCloudRunLimits(ACCOUNT)).defaults).toEqual({
      spendCapCredits: 100,
      sandboxHoursCap: 8,
    });
    expect(audits.map((audit) => audit.action)).toEqual([
      'cloud_runs.limits',
      'cloud_runs.limits',
      'cloud_runs.limits',
    ]);
    // A body that states nothing, or a cap past the bounds, is refused.
    expect(
      adminCloudRunLimitsBodySchema.safeParse({ reason: 'Nothing' }).success,
    ).toBe(false);
    expect(
      adminCloudRunLimitsBodySchema.safeParse({
        spendCapCredits: 0,
        reason: 'Free',
      }).success,
    ).toBe(false);
    expect(
      adminCloudRunLimitsBodySchema.safeParse({
        maxVcpus: 3,
        reason: 'Odd',
      }).success,
    ).toBe(false);
  });

  it('reads a run’s budget from its spend and its owner’s caps, once per interval, and nothing for a run that is gone', async () => {
    let now = 0;
    let spent = 12.5;
    let reads = 0;
    const budget = createCloudRunBudgetReads({
      owner: async (operationId) => (operationId === 'gone' ? null : ORG_OWNER),
      spent: async () => {
        reads += 1;
        return spent;
      },
      override: async () => ({
        spendCapCredits: 40,
        sandboxHoursCap: null,
        defaultVcpus: null,
        maxVcpus: null,
      }),
      now: () => now,
      ttlMs: 30_000,
    });
    expect(await budget.read('run-1')).toEqual({
      spentCredits: 12.5,
      spendCapCredits: 40,
      sandboxHoursCap: 8,
    });
    spent = 39;
    now = 10_000;
    expect((await budget.read('run-1'))?.spentCredits).toBe(12.5);
    now = 30_000;
    expect((await budget.read('run-1'))?.spentCredits).toBe(39);
    expect(reads).toBe(2);
    expect(await budget.read('gone')).toBeNull();

    // The run's session is exhausted once less than one call's reservation
    // is left under its ceiling.
    const session = (spentCredits: number) =>
      createCloudRunBudgetReads({
        owner: async () => ORG_OWNER,
        spent: async () => 0.1,
        override: async () => null,
        session: async () => ({
          spentCredits,
          ceilingCredits: 1,
          reservationCredits: 1,
        }),
        now: () => 0,
        ttlMs: 30_000,
      }).read('run-1');
    expect((await session(0))?.session).toEqual({
      spentCredits: 0,
      exhausted: false,
    });
    expect((await session(0.6))?.session).toEqual({
      spentCredits: 0.6,
      exhausted: true,
    });
  });

  it('times the sandbox of a supervision saved before sandbox time was kept from the claim that reads it', async () => {
    const legacyState = {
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
    };
    const row = (id: number, sandboxId: string | null, state: object) => ({
      id,
      operation_external_id: `run-${String(id)}`,
      phase: 'RUNNING',
      incarnation: 1,
      incarnation_id: `run-${String(id)}.1`,
      sandbox_id: sandboxId,
      process_id: null,
      state,
      wake_at: new Date(0),
      version: 3,
      claim_token: 'token',
    });
    const at = new Date('2026-11-15T00:00:00.000Z');
    claimRows = [
      row(1, 'sbx-1', legacyState),
      row(2, null, legacyState),
      row(3, 'sbx-3', {
        ...legacyState,
        sandboxMs: 60_000,
        sandboxSince: null,
      }),
    ];
    const claims = await PRISMA_CLOUD_RUN_SUPERVISION_STORE.claim({
      workerId: 'worker-1',
      limit: 10,
      ttlMs: 60_000,
      now: at,
    });
    expect(
      claims.map(({ supervision }) => [
        supervision.sandboxSince,
        supervision.sandboxMs,
        supervision.sessionCeilingCredits,
      ]),
    ).toEqual([
      // A live sandbox it never timed counts from this claim.
      [at, 0, null],
      [null, 0, null],
      // A record that kept its time keeps what it saved.
      [null, 60_000, null],
    ]);
  });

  it('claims a released supervision with or without the message its refusal said (CAN-6869)', async () => {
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
    const state = (released: object) => ({
      placement: null,
      sandboxRetried: false,
      launched: false,
      checkpointed: false,
      release: released,
      hostLossResumes: 0,
      providerResumes: 0,
      providerResumedAt: null,
      abandoned: 0,
      retry: null,
      leaseRenewAt: null,
      waitingSince: null,
      lastError: null,
    });
    const said = "The run's cloud worktree has uncommitted changes.";
    claimRows = [
      { ...release, failMessage: said },
      { ...release, failMessage: null },
      // Saved before releases kept a message.
      release,
    ].map((released, index) => ({
      id: index + 1,
      operation_external_id: `run-${String(index + 1)}`,
      phase: 'RELEASING',
      incarnation: 1,
      incarnation_id: `run-${String(index + 1)}.1`,
      sandbox_id: null,
      process_id: null,
      state: state(released),
      wake_at: new Date(0),
      version: 3,
      claim_token: 'token',
    }));
    const claims = await PRISMA_CLOUD_RUN_SUPERVISION_STORE.claim({
      workerId: 'worker-1',
      limit: 10,
      ttlMs: 60_000,
      now: new Date('2026-11-16T00:00:00.000Z'),
    });
    expect(
      claims.map(({ supervision }) => supervision.release?.failMessage ?? null),
    ).toEqual([said, null, null]);
  });

  it('reads afresh when asked, and raises a live session’s ceiling to a cap an administrator raised', async () => {
    let spent = 10;
    let cap = 40;
    let ceiling = 40;
    let failRaise = false;
    const raises: [string, number][] = [];
    const budget = createCloudRunBudgetReads({
      owner: async () => ORG_OWNER,
      spent: async () => spent,
      override: async () => ({
        spendCapCredits: cap,
        sandboxHoursCap: null,
        defaultVcpus: null,
        maxVcpus: null,
      }),
      session: async () => ({
        spentCredits: 39.5,
        ceilingCredits: ceiling,
        reservationCredits: 1,
      }),
      raiseSessionCeiling: async (operationId, ceilingCredits) => {
        if (failRaise) throw new Error('database unavailable');
        raises.push([operationId, ceilingCredits]);
        ceiling = ceilingCredits;
      },
      now: () => 0,
      ttlMs: 30_000,
    });
    // At its ceiling, the session is exhausted; nothing to raise.
    expect((await budget.read('run-1'))?.session?.exhausted).toBe(true);
    expect(raises).toEqual([]);
    // A kept read serves until a fresh one is asked for.
    spent = 39;
    expect((await budget.read('run-1'))?.spentCredits).toBe(10);
    expect((await budget.read('run-1', { fresh: true }))?.spentCredits).toBe(
      39,
    );
    // An administrator raises the cap to 200: the session's ceiling follows,
    // from the run's floor, and the run reads as having room again.
    cap = 200;
    const raised = await budget.read('run-1', {
      fresh: true,
      floorCredits: 5,
    });
    expect(raises).toEqual([['run-1', 205]]);
    expect(raised?.spendCapCredits).toBe(200);
    expect(raised?.session?.exhausted).toBe(false);
    // A lowered cap never lowers the ceiling (the ledger pauses the run).
    cap = 20;
    await budget.read('run-1', { fresh: true, floorCredits: 5 });
    expect(raises).toHaveLength(1);
    // A raise that fails reads the ceiling the proxy still holds.
    ceiling = 40;
    cap = 200;
    failRaise = true;
    expect(
      (await budget.read('run-1', { fresh: true }))?.session?.exhausted,
    ).toBe(true);
  });
});
