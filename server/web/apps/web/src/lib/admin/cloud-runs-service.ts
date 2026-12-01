// ---------------------------------------------------------------------------
// Administrator tools for cloud pipeline runs (CAN-6377, plan CP-44), served
// at `/api/admin/cloud/**` and used by the internal hub:
//
// - list and read any account's cloud runs, with the Core sandboxes and
//   processes each lease epoch ran in and the Core context accounts of the
//   people involved, so support can open the Core records;
// - cancel a run through the web core's own cancel (`CloudRunReads`,
//   CAN-6214), with the administrator recorded as who asked;
// - read and override an account's admitted-run cap;
// - flip a brand's kill switch for new cloud runs.
//
// Every change writes an `AdminAuditEvent` with the administrator's reason.
// The reason stays in the audit: a cancelled run tells its owner only that
// support cancelled it.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import { WEB_BRANDS } from '@canopy/brand/web';
import type {
  OperationOwner,
  WorkerPipelineExecution,
} from '@canopy/protocol/canopy-core';
import type { AdminPrincipal } from '@/lib/admin/require-admin';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';
import {
  WEB_CORE_CLOUD_RUN_ACCOUNT_CAP,
  cloudRunAccountCap,
} from '@/lib/web-core/cloud-run-admin-settings';
import {
  cloudRunDefaultSandboxHoursCap,
  cloudRunDefaultSpendCapCredits,
  cloudRunLimitsOf,
  cloudRunSandboxLimitsOf,
  readCloudRunOwnerLimitOverride,
} from '@/lib/web-core/cloud-run-limits';
import { admissionQueueKeyOf } from '@/lib/web-core/cloud-run-owner-policy';
import { cloudRunExecution } from '@/lib/web-core/cloud-run-projection';
import { webCoreCloudRunReads } from '@/lib/web-core/cloud-run-reads';
import { webCoreCloudRunService } from '@/lib/web-core/cloud-run-service';
import {
  countWebCoreAdmissions,
  getWebCoreAdmission,
  getWebCoreOperation,
  listWebCoreRunDelegations,
  listWebCoreRunOperationsForAdmin,
  lockWebCoreAdmissionPool,
  WEB_CORE_PIPELINE_RUN_KIND,
  type WebCoreOperationView,
} from '@/lib/web-core/run-records';
import type {
  AdminCloudRunAccount,
  AdminCloudRunCancelBody,
  AdminCloudRunCapBody,
  AdminCloudRunCapClearBody,
  AdminCloudRunKillSwitchBody,
  AdminCloudRunLimitsBody,
  AdminCloudRunLimitsClearBody,
  AdminCloudRunListQuery,
} from './cloud-runs-schemas';

export class CloudRunAdminError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'CloudRunAdminError';
  }
}

/** The audit actions this service writes. */
const AUDIT = {
  cancel: 'cloud_runs.cancel',
  cap: 'cloud_runs.cap',
  killSwitch: 'cloud_runs.kill_switch',
  limits: 'cloud_runs.limits',
} as const;

/** What a run's owner sees as the cancel's reason. */
const SUPPORT_CANCEL_REASON = 'Cancelled by support.';

/** A person or organization a run belongs to or was started by. */
export interface AdminCloudRunParty {
  readonly kind: 'user' | 'organization' | 'system';
  /** The user's or organization's external id; the raw id for a system owner. */
  readonly id: string;
  readonly email: string | null;
  readonly name: string | null;
}

export interface AdminCloudRunSummary {
  readonly operationId: string;
  /** The run operation's status (`queued`, `running`, … `cancelled`). */
  readonly status: string;
  readonly statusReason: string | null;
  readonly pipeline: {
    readonly definitionId: string;
    readonly source: string;
    readonly name: string;
    readonly contentHash: string | null;
    readonly packageDigest: string | null;
  };
  readonly owner: AdminCloudRunParty;
  /** Who started it; null for automation and system origins. */
  readonly initiator: AdminCloudRunParty | null;
  readonly cancellation: {
    readonly requestedAt: string;
    readonly requestedBy: string;
    readonly reason: string;
  } | null;
  readonly error: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
}

export interface AdminCloudRunLease {
  readonly leaseId: string;
  readonly leaseEpoch: number | null;
  readonly acquiredAt: string;
  readonly expiresAt: string | null;
  readonly releasedAt: string | null;
  readonly releaseReason: string | null;
  readonly coreSandboxId: string | null;
  readonly coreProcessId: string | null;
  readonly runnerDigest: string | null;
}

export interface AdminCloudRunDetail extends AdminCloudRunSummary {
  /** The run as its runner last reported it, merged with its record. */
  readonly execution: WorkerPipelineExecution;
  readonly admission: {
    readonly state: 'waiting' | 'admitted' | 'released';
    readonly enqueuedAt: string;
    readonly admittedAt: string | null;
    readonly releasedAt: string | null;
  } | null;
  readonly core: {
    /**
     * The Core context accounts of the run's Personal owner and of the
     * person who started it, for the Core admin tools.
     */
    readonly contextAccounts: ReadonlyArray<{
      readonly userExternalId: string;
      readonly coreContextAccountId: string;
    }>;
    /** Every dispatch of the run, each with its lease epochs, oldest first. */
    readonly delegations: ReadonlyArray<{
      readonly delegationId: string;
      readonly operation: string;
      readonly targetId: string;
      readonly state: string;
      readonly resolution: string | null;
      readonly dispatchedAt: string | null;
      readonly settledAt: string | null;
      readonly leases: readonly AdminCloudRunLease[];
    }>;
  };
}

export interface AdminCloudRunCapView {
  readonly account: AdminCloudRunAccount;
  readonly defaultCap: number;
  readonly effectiveCap: number;
  readonly override: {
    readonly cap: number;
    readonly reason: string;
    readonly updatedBy: string;
    readonly updatedAt: string;
  } | null;
  readonly admitted: number;
  readonly waiting: number;
}

export interface AdminCloudRunKillSwitchView {
  readonly brandId: string;
  readonly brandName: string;
  readonly engaged: boolean;
  readonly reason: string | null;
  readonly updatedBy: string | null;
  readonly updatedAt: string | null;
}

/** The web core principal an administrator acts as. */
function principalOf(actor: AdminPrincipal): string {
  return `user:${actor.externalId}`;
}

const USER_PRINCIPAL = /^user:(.+)$/;

function userExternalIdOf(principalId: string | null): string | null {
  return principalId === null
    ? null
    : (USER_PRINCIPAL.exec(principalId)?.[1] ?? null);
}

const StartPinSchema = z.looseObject({
  definitionId: z.string(),
  source: z.string(),
});

const CursorSchema = z.strictObject({
  createdAt: z.iso.datetime({ offset: true }),
  operationId: z.uuid(),
});

function encodeCursor(run: WebCoreOperationView): string {
  return Buffer.from(
    JSON.stringify({
      createdAt: run.record.createdAt,
      operationId: run.record.operationId,
    }),
    'utf8',
  ).toString('base64url');
}

function decodeCursor(cursor: string): {
  createdAt: Date;
  operationId: string;
} {
  try {
    const parsed = CursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
    );
    if (parsed.success)
      return {
        createdAt: new Date(parsed.data.createdAt),
        operationId: parsed.data.operationId,
      };
  } catch {
    // Reported below.
  }
  throw new CloudRunAdminError(400, 'Invalid cursor');
}

/** The people and organizations a page of runs names, looked up at once. */
async function partiesOf(runs: readonly WebCoreOperationView[]): Promise<{
  users: Map<string, { email: string; name: string | null; id: number }>;
  organizations: Map<string, { name: string }>;
}> {
  const userIds = new Set<string>();
  const organizationIds = new Set<string>();
  for (const run of runs) {
    const { owner } = run.record;
    if (owner.kind === 'organization') organizationIds.add(owner.id);
    for (const principal of [
      owner.kind === 'principal' ? owner.id : null,
      run.initiatorId,
    ]) {
      const externalId = userExternalIdOf(principal);
      if (externalId !== null) userIds.add(externalId);
    }
  }
  const uuids = (ids: Set<string>): string[] =>
    [...ids].filter((id) => z.uuid().safeParse(id).success);
  const [users, organizations] = await Promise.all([
    prisma.user.findMany({
      where: { externalId: { in: uuids(userIds) } },
      select: { id: true, externalId: true, email: true, name: true },
    }),
    prisma.organization.findMany({
      where: { externalId: { in: uuids(organizationIds) } },
      select: { externalId: true, name: true },
    }),
  ]);
  return {
    users: new Map(
      users.map((user) => [
        user.externalId,
        { id: user.id, email: user.email, name: user.name },
      ]),
    ),
    organizations: new Map(
      organizations.map((organization) => [
        organization.externalId,
        { name: organization.name },
      ]),
    ),
  };
}

type Parties = Awaited<ReturnType<typeof partiesOf>>;

function personOf(principalId: string, parties: Parties): AdminCloudRunParty {
  const externalId = userExternalIdOf(principalId);
  const user = externalId === null ? undefined : parties.users.get(externalId);
  return {
    kind: externalId === null ? 'system' : 'user',
    id: externalId ?? principalId,
    email: user?.email ?? null,
    name: user?.name ?? null,
  };
}

function ownerOf(owner: OperationOwner, parties: Parties): AdminCloudRunParty {
  switch (owner.kind) {
    case 'principal':
      return personOf(owner.id, parties);
    case 'organization':
      return {
        kind: 'organization',
        id: owner.id,
        email: null,
        name: parties.organizations.get(owner.id)?.name ?? null,
      };
    case 'system':
      return { kind: 'system', id: owner.id, email: null, name: null };
  }
}

function summaryOf(
  run: WebCoreOperationView,
  parties: Parties,
): AdminCloudRunSummary {
  const { record } = run;
  const pin = StartPinSchema.safeParse(run.startParams);
  const execution = cloudRunExecution(run, null);
  return {
    operationId: record.operationId,
    status: record.status,
    statusReason: run.statusReason,
    pipeline: {
      definitionId: pin.success ? pin.data.definitionId : execution.pipelineId,
      source: pin.success ? pin.data.source : execution.definitionSource,
      name: execution.name,
      contentHash: run.definition?.contentHash ?? null,
      packageDigest: run.definition?.packageDigest ?? null,
    },
    owner: ownerOf(record.owner, parties),
    initiator:
      run.initiatorId === null ? null : personOf(run.initiatorId, parties),
    cancellation: record.cancellation,
    error: record.error?.message ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    completedAt: record.completedAt,
  };
}

/** A person by external id or email, as the web core principal their runs name. */
async function principalForUser(user: string): Promise<string | null> {
  const where: Prisma.UserWhereInput = z.uuid().safeParse(user).success
    ? { externalId: user }
    : { email: { equals: user, mode: 'insensitive' } };
  const found = await prisma.user.findFirst({
    where,
    select: { externalId: true },
  });
  return found === null ? null : `user:${found.externalId}`;
}

export async function listAdminCloudRuns(
  query: AdminCloudRunListQuery,
): Promise<{
  runs: AdminCloudRunSummary[];
  nextCursor: string | null;
}> {
  let principalId: string | undefined;
  if (query.user !== undefined) {
    const found = await principalForUser(query.user);
    if (found === null) return { runs: [], nextCursor: null };
    principalId = found;
  }
  const runs = await listWebCoreRunOperationsForAdmin({
    ...(principalId === undefined ? {} : { principalId }),
    ...(query.organization === undefined
      ? {}
      : { organizationId: query.organization }),
    ...(query.status === undefined ? {} : { statuses: [query.status] }),
    ...(query.pipeline === undefined ? {} : { definitionId: query.pipeline }),
    ...(query.cursor === undefined
      ? {}
      : { after: decodeCursor(query.cursor) }),
    limit: query.limit + 1,
  });
  const page = runs.slice(0, query.limit);
  const parties = await partiesOf(page);
  return {
    runs: page.map((run) => summaryOf(run, parties)),
    nextCursor:
      runs.length > query.limit && page.length > 0
        ? encodeCursor(page[page.length - 1])
        : null,
  };
}

async function runOrNotFound(
  operationId: string,
): Promise<WebCoreOperationView> {
  const run = z.uuid().safeParse(operationId).success
    ? await getWebCoreOperation(operationId)
    : null;
  if (run === null || run.record.kind !== WEB_CORE_PIPELINE_RUN_KIND)
    throw new CloudRunAdminError(404, 'Cloud run not found');
  return run;
}

export async function getAdminCloudRun(
  operationId: string,
): Promise<AdminCloudRunDetail> {
  const run = await runOrNotFound(operationId);
  const parties = await partiesOf([run]);
  const reads = await webCoreCloudRunReads();
  const [view, admission, delegations] = await Promise.all([
    reads.view(run, false),
    getWebCoreAdmission(run.record.operationId),
    listWebCoreRunDelegations(run.record.operationId),
  ]);
  const people = [
    ...new Set(
      [
        run.record.owner.kind === 'principal' ? run.record.owner.id : null,
        run.initiatorId,
      ]
        .map(userExternalIdOf)
        .flatMap((id) => (id === null ? [] : [id])),
    ),
  ];
  const accounts = await prisma.cloudAccount.findMany({
    where: { user: { externalId: { in: people } } },
    select: {
      coreContextAccountId: true,
      user: { select: { externalId: true } },
    },
  });
  return {
    ...summaryOf(run, parties),
    execution: view.execution,
    admission:
      admission === null
        ? null
        : {
            state: admission.state,
            enqueuedAt: admission.enqueuedAt,
            admittedAt: admission.admittedAt,
            releasedAt: admission.releasedAt,
          },
    core: {
      contextAccounts: accounts.map((account) => ({
        userExternalId: account.user.externalId,
        coreContextAccountId: account.coreContextAccountId,
      })),
      delegations: delegations.map(({ delegation, leases }) => ({
        delegationId: delegation.delegationId,
        operation: delegation.operation.name,
        targetId: delegation.targetId,
        state: delegation.state,
        resolution: delegation.resolution,
        dispatchedAt: delegation.dispatchedAt,
        settledAt: delegation.settledAt,
        leases: leases.map(({ record, executor }) => ({
          leaseId: record.leaseId,
          leaseEpoch: record.leaseEpoch ?? null,
          acquiredAt: record.acquiredAt,
          expiresAt: record.expiresAt,
          releasedAt: record.releasedAt,
          releaseReason: record.releaseReason,
          coreSandboxId: executor.coreSandboxId,
          coreProcessId: executor.coreProcessId,
          runnerDigest: executor.runnerDigest,
        })),
      })),
    },
  };
}

interface AuditInput {
  readonly action: (typeof AUDIT)[keyof typeof AUDIT];
  readonly actor: AdminPrincipal;
  readonly reason: string;
  readonly onBehalfOf: string | undefined;
  readonly targetUserIds: readonly number[];
  readonly payload: Record<string, Prisma.InputJsonValue | null>;
  readonly idempotencyKey?: string;
}

function auditData(input: AuditInput): Prisma.AdminAuditEventCreateInput {
  return {
    action: input.action,
    actor: { connect: { id: input.actor.id } },
    actorVia: input.actor.via,
    reason: input.reason,
    targetUserIds: [...new Set(input.targetUserIds)],
    payload: {
      version: 1,
      actor: {
        externalId: input.actor.externalId,
        isServiceAccount: input.actor.isServiceAccount,
      },
      onBehalfOf: input.onBehalfOf ?? null,
      ...input.payload,
    },
    ...(input.idempotencyKey === undefined
      ? {}
      : { idempotencyKey: input.idempotencyKey }),
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

const CANCEL_OUTCOMES = ['cancelled', 'requested', 'already-terminal'] as const;
type CancelOutcome = (typeof CANCEL_OUTCOMES)[number];

/** A cancel's audit: claimed `pending`, then its outcome or `failed`. */
const CancelAuditSchema = z.looseObject({
  operationId: z.string(),
  outcome: z.enum([...CANCEL_OUTCOMES, 'pending', 'failed']),
});

export interface AdminCloudRunCancelResult {
  readonly outcome: CancelOutcome;
  readonly replayed: boolean;
  readonly auditId: string;
  readonly run: AdminCloudRunSummary;
}

/** The people a run concerns, by internal id, for the audit. */
function targetUsersOf(run: WebCoreOperationView, parties: Parties): number[] {
  const summary = summaryOf(run, parties);
  return [summary.owner, summary.initiator].flatMap((party) => {
    const user =
      party?.kind === 'user' ? parties.users.get(party.id) : undefined;
    return user === undefined ? [] : [user.id];
  });
}

/**
 * Claims the cancel's audit row, and with it the `Idempotency-Key`, before
 * anything is cancelled: a concurrent request with the same key finds the
 * claim instead of cancelling again. Answers the existing row when the key
 * was claimed already, refusing it for another run.
 */
async function claimCancelAudit(input: {
  readonly operationId: string;
  readonly run: WebCoreOperationView;
  readonly body: AdminCloudRunCancelBody;
  readonly actor: AdminPrincipal;
  readonly idempotencyKey: string | undefined;
}): Promise<{
  readonly auditId: string;
  readonly recorded: CancelOutcome | 'pending' | 'failed';
  readonly created: boolean;
  /** When the claim last changed: its creation, or the last takeover. */
  readonly updatedAt: Date;
}> {
  const { idempotencyKey } = input;
  const existing = async () => {
    if (idempotencyKey === undefined) return null;
    const row = await prisma.adminAuditEvent.findUnique({
      where: {
        action_idempotencyKey: { action: AUDIT.cancel, idempotencyKey },
      },
      select: { externalId: true, payload: true, updatedAt: true },
    });
    if (row === null) return null;
    const recorded = CancelAuditSchema.safeParse(row.payload);
    if (!recorded.success || recorded.data.operationId !== input.operationId)
      throw new CloudRunAdminError(
        409,
        'This Idempotency-Key was used for another request',
      );
    return {
      auditId: row.externalId,
      recorded: recorded.data.outcome,
      created: false,
      updatedAt: row.updatedAt,
    };
  };
  const found = await existing();
  if (found !== null) return found;
  try {
    const audit = await prisma.adminAuditEvent.create({
      data: auditData({
        action: AUDIT.cancel,
        actor: input.actor,
        reason: input.body.reason,
        onBehalfOf: input.body.onBehalfOf,
        targetUserIds: targetUsersOf(input.run, await partiesOf([input.run])),
        payload: {
          operationId: input.operationId,
          outcome: 'pending',
          ownerKind: input.run.record.owner.kind,
          ownerId: input.run.record.owner.id,
        },
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      }),
      select: { externalId: true, updatedAt: true },
    });
    return {
      auditId: audit.externalId,
      recorded: 'pending',
      created: true,
      updatedAt: audit.updatedAt,
    };
  } catch (error) {
    // A concurrent request with this key claimed it first.
    if (isUniqueViolation(error)) {
      const winner = await existing();
      if (winner !== null) return winner;
    }
    throw error;
  }
}

/** A pending claim younger than this belongs to a request still running. */
const CANCEL_CLAIM_STALE_MS = 60_000;

function cancelInProgress(): CloudRunAdminError {
  return new CloudRunAdminError(
    409,
    'A cancel with this Idempotency-Key is still in progress. Retry shortly with the same key.',
  );
}

async function auditPayloadOf(auditId: string): Promise<Prisma.JsonObject> {
  const row = await prisma.adminAuditEvent.findUniqueOrThrow({
    where: { externalId: auditId },
    select: { payload: true },
  });
  return typeof row.payload === 'object' &&
    row.payload !== null &&
    !Array.isArray(row.payload)
    ? row.payload
    : {};
}

/** Only while the claim holds no final outcome. */
function unsettledCancel(auditId: string): Prisma.AdminAuditEventWhereInput {
  return {
    externalId: auditId,
    OR: [
      { payload: { path: ['outcome'], equals: 'pending' } },
      { payload: { path: ['outcome'], equals: 'failed' } },
    ],
  };
}

/**
 * Takes over a claim whose cancel failed or whose request died, at the
 * revision this request read, so one resend of several runs it again.
 */
async function takeOverCancelClaim(
  auditId: string,
  updatedAt: Date,
): Promise<boolean> {
  const payload = await auditPayloadOf(auditId);
  const { count } = await prisma.adminAuditEvent.updateMany({
    where: { ...unsettledCancel(auditId), updatedAt },
    data: {
      payload: { ...payload, outcome: 'pending' },
      updatedAt: new Date(),
    },
  });
  return count === 1;
}

/** Records the claim's outcome; a final outcome is never replaced. */
async function recordCancelOutcome(
  auditId: string,
  outcome: CancelOutcome | 'failed',
): Promise<void> {
  const payload = await auditPayloadOf(auditId);
  await prisma.adminAuditEvent.updateMany({
    where: unsettledCancel(auditId),
    data: { payload: { ...payload, outcome } },
  });
}

/**
 * Cancels a run through the web core's cancel. Its audit row is claimed
 * first, and only the request holding the claim cancels. A resend with the
 * same `Idempotency-Key` answers the recorded outcome; while the first
 * request is still running it is refused as in progress, and a claim whose
 * cancel failed or whose request died is taken over and run again (the
 * cancel itself is idempotent). The key with another run is refused.
 */
export async function cancelAdminCloudRun(
  rawOperationId: string,
  body: AdminCloudRunCancelBody,
  actor: AdminPrincipal,
  idempotencyKey: string | undefined,
): Promise<AdminCloudRunCancelResult> {
  const operationId = rawOperationId.toLowerCase();
  const run = await runOrNotFound(operationId);
  const claim = await claimCancelAudit({
    operationId,
    run,
    body,
    actor,
    idempotencyKey,
  });
  if (claim.recorded !== 'pending' && claim.recorded !== 'failed') {
    const current = await runOrNotFound(operationId);
    return {
      outcome: claim.recorded,
      replayed: true,
      auditId: claim.auditId,
      run: summaryOf(current, await partiesOf([current])),
    };
  }
  if (!claim.created) {
    const running =
      claim.recorded === 'pending' &&
      Date.now() - claim.updatedAt.getTime() < CANCEL_CLAIM_STALE_MS;
    if (running || !(await takeOverCancelClaim(claim.auditId, claim.updatedAt)))
      throw cancelInProgress();
  }
  const reads = await webCoreCloudRunReads();
  let cancelled: Awaited<ReturnType<typeof reads.adminCancel>>;
  try {
    cancelled = await reads.adminCancel({
      operationId,
      // The runner deduplicates a resend under the same key.
      idempotencyKey: idempotencyKey ?? claim.auditId,
      requestedBy: principalOf(actor),
      reason: SUPPORT_CANCEL_REASON,
    });
  } catch (error) {
    await recordCancelOutcome(claim.auditId, 'failed');
    throw error;
  }
  if (cancelled === null) {
    await recordCancelOutcome(claim.auditId, 'failed');
    throw new CloudRunAdminError(404, 'Cloud run not found');
  }
  await recordCancelOutcome(claim.auditId, cancelled.outcome);
  return {
    outcome: cancelled.outcome,
    replayed: !claim.created,
    auditId: claim.auditId,
    run: summaryOf(cancelled.run, await partiesOf([cancelled.run])),
  };
}

/** The run owner an account names, and the people it concerns. */
async function ownerOfAccount(account: AdminCloudRunAccount): Promise<{
  owner: OperationOwner;
  targetUserIds: number[];
}> {
  if (account.kind === 'user') {
    const user = await prisma.user.findUnique({
      where: { externalId: account.id },
      select: { id: true },
    });
    if (user === null) throw new CloudRunAdminError(404, 'User not found');
    return {
      owner: { kind: 'principal', id: `user:${account.id}` },
      targetUserIds: [user.id],
    };
  }
  const organization = await prisma.organization.findUnique({
    where: { externalId: account.id },
    select: { id: true },
  });
  if (organization === null)
    throw new CloudRunAdminError(404, 'Organization not found');
  return {
    owner: { kind: 'organization', id: account.id },
    targetUserIds: [],
  };
}

async function capView(
  account: AdminCloudRunAccount,
  owner: OperationOwner,
): Promise<AdminCloudRunCapView> {
  const queueKey = admissionQueueKeyOf(owner);
  const [override, effectiveCap, counts] = await Promise.all([
    prisma.cloudRunAccountCapOverride.findUnique({
      where: {
        ownerKind_ownerId: { ownerKind: owner.kind, ownerId: owner.id },
      },
      select: { cap: true, reason: true, updatedBy: true, updatedAt: true },
    }),
    cloudRunAccountCap(queueKey),
    countWebCoreAdmissions(queueKey),
  ]);
  return {
    account,
    defaultCap: WEB_CORE_CLOUD_RUN_ACCOUNT_CAP,
    effectiveCap,
    override:
      override === null
        ? null
        : {
            cap: override.cap,
            reason: override.reason,
            updatedBy: override.updatedBy,
            updatedAt: override.updatedAt.toISOString(),
          },
    admitted: counts.admitted,
    waiting: counts.waiting,
  };
}

export async function getAdminCloudRunCap(
  account: AdminCloudRunAccount,
): Promise<AdminCloudRunCapView> {
  const { owner } = await ownerOfAccount(account);
  return capView(account, owner);
}

/**
 * Sets or clears an account's cap, then admits its waiting runs up to the
 * new cap. Lowering a cap never stops admitted runs; the account admits no
 * more until it holds fewer than the cap.
 */
async function changeCap(
  account: AdminCloudRunAccount,
  change: { readonly cap: number | null; readonly reason: string },
  onBehalfOf: string | undefined,
  actor: AdminPrincipal,
): Promise<AdminCloudRunCapView> {
  const { owner, targetUserIds } = await ownerOfAccount(account);
  const key = { ownerKind: owner.kind, ownerId: owner.id };
  await prisma.$transaction(async (tx) => {
    // Admission reads the cap under this lock, so it never admits under the
    // cap this change replaces once the change has committed.
    await lockWebCoreAdmissionPool(tx, admissionQueueKeyOf(owner));
    const before = await tx.cloudRunAccountCapOverride.findUnique({
      where: { ownerKind_ownerId: key },
      select: { cap: true },
    });
    if (change.cap === null)
      await tx.cloudRunAccountCapOverride.deleteMany({ where: key });
    else
      await tx.cloudRunAccountCapOverride.upsert({
        where: { ownerKind_ownerId: key },
        create: {
          ...key,
          cap: change.cap,
          reason: change.reason,
          updatedBy: principalOf(actor),
        },
        update: {
          cap: change.cap,
          reason: change.reason,
          updatedBy: principalOf(actor),
        },
      });
    await tx.adminAuditEvent.create({
      data: auditData({
        action: AUDIT.cap,
        actor,
        reason: change.reason,
        onBehalfOf,
        targetUserIds,
        payload: {
          ownerKind: owner.kind,
          ownerId: owner.id,
          previousCap: before?.cap ?? null,
          cap: change.cap,
        },
      }),
    });
  });
  await webCoreCloudRunService.admitWaiting(admissionQueueKeyOf(owner));
  return capView(account, owner);
}

export function setAdminCloudRunCap(
  account: AdminCloudRunAccount,
  body: AdminCloudRunCapBody,
  actor: AdminPrincipal,
): Promise<AdminCloudRunCapView> {
  return changeCap(
    account,
    { cap: body.cap, reason: body.reason },
    body.onBehalfOf,
    actor,
  );
}

export function clearAdminCloudRunCap(
  account: AdminCloudRunAccount,
  body: AdminCloudRunCapClearBody,
  actor: AdminPrincipal,
): Promise<AdminCloudRunCapView> {
  return changeCap(
    account,
    { cap: null, reason: body.reason },
    body.onBehalfOf,
    actor,
  );
}

function killSwitchView(
  brand: { readonly id: string; readonly name: string },
  row: {
    engaged: boolean;
    reason: string;
    updatedBy: string;
    updatedAt: Date;
  } | null,
): AdminCloudRunKillSwitchView {
  return {
    brandId: brand.id,
    brandName: brand.name,
    engaged: row?.engaged ?? false,
    reason: row?.reason ?? null,
    updatedBy: row?.updatedBy ?? null,
    updatedAt: row?.updatedAt.toISOString() ?? null,
  };
}

export async function listAdminCloudRunKillSwitches(): Promise<{
  killSwitches: AdminCloudRunKillSwitchView[];
}> {
  const rows = await prisma.cloudRunKillSwitch.findMany({
    select: {
      brandId: true,
      engaged: true,
      reason: true,
      updatedBy: true,
      updatedAt: true,
    },
  });
  const byBrand = new Map(rows.map((row) => [row.brandId, row]));
  return {
    killSwitches: WEB_BRANDS.map((brand) =>
      killSwitchView(
        { id: brand.id, name: brand.displayName },
        byBrand.get(brand.id) ?? null,
      ),
    ),
  };
}

export async function setAdminCloudRunKillSwitch(
  brandId: string,
  body: AdminCloudRunKillSwitchBody,
  actor: AdminPrincipal,
): Promise<AdminCloudRunKillSwitchView> {
  const brand = WEB_BRANDS.find((candidate) => candidate.id === brandId);
  if (brand === undefined) throw new CloudRunAdminError(404, 'Brand not found');
  const row = await prisma.$transaction(async (tx) => {
    const before = await tx.cloudRunKillSwitch.findUnique({
      where: { brandId },
      select: { engaged: true },
    });
    const written = await tx.cloudRunKillSwitch.upsert({
      where: { brandId },
      create: {
        brandId,
        engaged: body.engaged,
        reason: body.reason,
        updatedBy: principalOf(actor),
      },
      update: {
        engaged: body.engaged,
        reason: body.reason,
        updatedBy: principalOf(actor),
      },
      select: { engaged: true, reason: true, updatedBy: true, updatedAt: true },
    });
    await tx.adminAuditEvent.create({
      data: auditData({
        action: AUDIT.killSwitch,
        actor,
        reason: body.reason,
        onBehalfOf: body.onBehalfOf,
        targetUserIds: [],
        payload: {
          brandId,
          previouslyEngaged: before?.engaged ?? false,
          engaged: body.engaged,
        },
      }),
    });
    return written;
  });
  return killSwitchView({ id: brand.id, name: brand.displayName }, row);
}

/** An account's cloud run limits (CAN-6881): defaults, override and what applies. */
export interface AdminCloudRunLimitsView {
  readonly account: AdminCloudRunAccount;
  readonly defaults: {
    readonly spendCapCredits: number;
    readonly sandboxHoursCap: number;
  };
  readonly override: {
    readonly spendCapCredits: number | null;
    readonly sandboxHoursCap: number | null;
    readonly defaultVcpus: number | null;
    readonly maxVcpus: number | null;
    readonly reason: string;
    readonly updatedBy: string;
    readonly updatedAt: string;
  } | null;
  readonly effective: {
    readonly spendCapCredits: number;
    readonly sandboxHoursCap: number;
    readonly defaultVcpus: number | null;
    readonly maxVcpus: number | null;
  };
}

async function limitsView(
  account: AdminCloudRunAccount,
  owner: OperationOwner,
): Promise<AdminCloudRunLimitsView> {
  const row = await prisma.cloudRunOwnerLimit.findUnique({
    where: { ownerKind_ownerId: { ownerKind: owner.kind, ownerId: owner.id } },
    select: { reason: true, updatedBy: true, updatedAt: true },
  });
  const override = await readCloudRunOwnerLimitOverride(owner);
  const limits = cloudRunLimitsOf(override);
  const sandbox = cloudRunSandboxLimitsOf(override);
  return {
    account,
    defaults: {
      spendCapCredits: cloudRunDefaultSpendCapCredits(),
      sandboxHoursCap: cloudRunDefaultSandboxHoursCap(),
    },
    override:
      row === null || override === null
        ? null
        : {
            ...override,
            reason: row.reason,
            updatedBy: row.updatedBy,
            updatedAt: row.updatedAt.toISOString(),
          },
    effective: {
      ...limits,
      defaultVcpus: sandbox?.defaultVcpus ?? null,
      maxVcpus: sandbox?.maxVcpus ?? null,
    },
  };
}

export async function getAdminCloudRunLimits(
  account: AdminCloudRunAccount,
): Promise<AdminCloudRunLimitsView> {
  const { owner } = await ownerOfAccount(account);
  return limitsView(account, owner);
}

/**
 * Sets an account's run limits: each stated field overrides its default, a
 * null puts the default back, and an omitted one keeps what was set. A run
 * already running reads its caps again as it runs; its sandbox size was
 * fixed when it started.
 */
export async function setAdminCloudRunLimits(
  account: AdminCloudRunAccount,
  body: AdminCloudRunLimitsBody,
  actor: AdminPrincipal,
): Promise<AdminCloudRunLimitsView> {
  const { owner, targetUserIds } = await ownerOfAccount(account);
  const key = { ownerKind: owner.kind, ownerId: owner.id };
  const stated = {
    ...(body.spendCapCredits === undefined
      ? {}
      : { spendCapCredits: body.spendCapCredits }),
    ...(body.sandboxHoursCap === undefined
      ? {}
      : { sandboxHoursCap: body.sandboxHoursCap }),
    ...(body.defaultVcpus === undefined
      ? {}
      : { defaultVcpus: body.defaultVcpus }),
    ...(body.maxVcpus === undefined ? {} : { maxVcpus: body.maxVcpus }),
  };
  await prisma.$transaction(async (tx) => {
    const before = await tx.cloudRunOwnerLimit.findUnique({
      where: { ownerKind_ownerId: key },
      select: {
        spendCapCredits: true,
        sandboxHoursCap: true,
        defaultVcpus: true,
        maxVcpus: true,
      },
    });
    await tx.cloudRunOwnerLimit.upsert({
      where: { ownerKind_ownerId: key },
      create: {
        ...key,
        ...stated,
        reason: body.reason,
        updatedBy: principalOf(actor),
      },
      update: { ...stated, reason: body.reason, updatedBy: principalOf(actor) },
    });
    await tx.adminAuditEvent.create({
      data: auditData({
        action: AUDIT.limits,
        actor,
        reason: body.reason,
        onBehalfOf: body.onBehalfOf,
        targetUserIds,
        payload: {
          ownerKind: owner.kind,
          ownerId: owner.id,
          previous:
            before === null
              ? null
              : {
                  spendCapCredits: before.spendCapCredits?.toString() ?? null,
                  sandboxHoursCap: before.sandboxHoursCap?.toString() ?? null,
                  defaultVcpus: before.defaultVcpus,
                  maxVcpus: before.maxVcpus,
                },
          change: stated,
        },
      }),
    });
  });
  return limitsView(account, owner);
}

/** Drops the account's override, so every default applies again. */
export async function clearAdminCloudRunLimits(
  account: AdminCloudRunAccount,
  body: AdminCloudRunLimitsClearBody,
  actor: AdminPrincipal,
): Promise<AdminCloudRunLimitsView> {
  const { owner, targetUserIds } = await ownerOfAccount(account);
  await prisma.$transaction(async (tx) => {
    const deleted = await tx.cloudRunOwnerLimit.deleteMany({
      where: { ownerKind: owner.kind, ownerId: owner.id },
    });
    await tx.adminAuditEvent.create({
      data: auditData({
        action: AUDIT.limits,
        actor,
        reason: body.reason,
        onBehalfOf: body.onBehalfOf,
        targetUserIds,
        payload: {
          ownerKind: owner.kind,
          ownerId: owner.id,
          cleared: deleted.count > 0,
        },
      }),
    });
  });
  return limitsView(account, owner);
}
