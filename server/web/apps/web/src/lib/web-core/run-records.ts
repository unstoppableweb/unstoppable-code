// ---------------------------------------------------------------------------
// Durable web core operation and delegation records (CAN-6162, plan CP-17).
//
// The web core's idempotency records last 24 hours; a cloud run outlives
// them. This is its store: the operation (kind `core.pipeline.run` for a
// cloud run, with its pinned definition), the execution target, delegation
// and delegation lease shaped like `@canopy/protocol` `delegation/records.ts`,
// the run's execution event log, artifact and checkpoint references to
// object storage, and the admission queue.
//
// ADR 31 lease rules: each grant to a new executor incarnation raises the
// delegation's lease epoch, separate from the primary's `runEpoch`, and
// releases the epoch it replaces as `superseded`. Every executor write
// presents the epoch it was granted and runs under a lock on the delegation
// row, so it lands only while that epoch is current and unreleased; anything
// else is a `WebCoreStaleLeaseEpochError`. Only the primary renews, and the
// lease keeps the last renewal and its actor. An expired lease still takes
// writes until the primary releases it: expiry proves only loss of contact.
//
// Retention (CAN-6870, plan CP-53): a terminal operation records
// `retainUntil`, 90 days on, as do its artifacts, whose objects are deleted
// with them. Its checkpoints are due when it ends: nothing resumes a run that
// ended. `cloud-run-retention.ts` deletes what is due once the run is fenced
// (every lease epoch released, its supervision ended). Admission policy
// (CP-18, `cloud-run-service.ts`), the supervisor (CP-19) and serving (CP-20,
// CP-21) are callers.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CORE_PIPELINE_STEP_LOG_READ_LIMIT_MAX,
  CanopyJsonValueSchema,
  CanopyWorkspaceScopeSchema,
  DelegationLeaseRecordSchema,
  DelegationRecordSchema,
  DelegationSecretFingerprintSchema,
  ExecutionTargetRecordSchema,
  OperationCancellationSchema,
  OperationFailureSchema,
  OperationKindSchema,
  OperationOriginSchema,
  OperationOwnerSchema,
  OperationRecordSchema,
  canopyJsonValueSchemaWithin,
  isTerminalOperationStatus,
  type CanopyJsonValue,
  type CanopyWorkspaceScope,
  type DelegationDispatchInput,
  type DelegationLeaseRecord,
  type DelegationLeaseReleaseReason,
  type DelegationLeaseTerms,
  type DelegationRecord,
  type DelegationResolution,
  type DelegationState,
  type ExecutionTargetRecord,
  type ExecutionTargetRegistration,
  type OperationCancellation,
  type OperationFailure,
  type OperationOrigin,
  type OperationOwner,
  type OperationRecord,
  type OperationStatus,
  WorkerPipelineArtifactSchema,
  type WorkerPipelineArtifact,
} from '@canopy/protocol/canopy-core';
import {
  Prisma,
  type WebCoreAdmissionQueueEntry,
  type WebCoreDelegation,
  type WebCoreDelegationLease,
  type WebCoreDelegationResolution,
  type WebCoreDelegationState,
  type WebCoreExecutionArtifact,
  type WebCoreExecutionEvent,
  type WebCoreExecutionTarget,
  type WebCoreLeaseReleaseReason,
  type WebCoreOperation,
  type WebCoreOperationStatus,
} from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { workflowSnapshotPipelineDataId } from '@/lib/web-core/cloud-run-workflow-snapshot-ids';
import { WEB_CORE_RUN_CHANNEL } from '@/lib/realtime/pg-listener';

/** The operation kind of a cloud pipeline run. */
export const WEB_CORE_PIPELINE_RUN_KIND = 'core.pipeline.run';

/**
 * How long a terminal run's records, logs and artifacts are kept (CAN-6870,
 * plan CP-53): 90 days from the end of the run.
 */
export const WEB_CORE_RUN_RECORD_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/** The most events one append may carry. */
export const WEB_CORE_EVENT_APPEND_MAX = 500;

/**
 * The largest start parameters a cloud run records, as UTF-8 JSON: room for
 * a definition document at its 1 MiB limit with its inputs.
 */
export const WEB_CORE_START_PARAMS_MAX_BYTES = 4 * 1024 * 1024;

const StartParamsSchema = canopyJsonValueSchemaWithin(
  WEB_CORE_START_PARAMS_MAX_BYTES,
);

/**
 * The largest event payload a run records, as UTF-8 JSON: room for a run
 * read with its detail projection (CAN-6214), past the generic JSON value
 * bound the other events stay well within.
 */
export const WEB_CORE_EVENT_PAYLOAD_MAX_BYTES = 4 * 1024 * 1024;

export const WebCoreEventPayloadSchema = canopyJsonValueSchemaWithin(
  WEB_CORE_EVENT_PAYLOAD_MAX_BYTES,
);

/** The lease epoch an executor write presents, with its delegation. */
export interface WebCoreLeaseFence {
  readonly delegationId: string;
  readonly leaseEpoch: number;
}

/**
 * An executor write refused by the lease fence. `superseded`: a newer epoch
 * was granted. `unknown`: the presented epoch was never granted. `released`:
 * the presented epoch has ended. `expired`: a renewal came after the TTL; the
 * primary must grant a new epoch instead.
 */
export class WebCoreStaleLeaseEpochError extends Error {
  readonly name = 'WebCoreStaleLeaseEpochError';
  constructor(
    readonly fence: WebCoreLeaseFence,
    readonly reason: 'superseded' | 'unknown' | 'released' | 'expired',
    readonly currentEpoch: number,
  ) {
    super(
      `Lease epoch ${String(fence.leaseEpoch)} of delegation ${fence.delegationId} is ${reason}; the current epoch is ${String(currentEpoch)}.`,
    );
  }
}

/** A record write refused for a reason other than the lease fence. */
export class WebCoreRunRecordError extends Error {
  readonly name = 'WebCoreRunRecordError';
  constructor(
    readonly code: 'not_found' | 'conflict' | 'invalid',
    message: string,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Protocol values and their database enums.

const OPERATION_STATUS = {
  queued: 'QUEUED',
  running: 'RUNNING',
  paused: 'PAUSED',
  completed: 'COMPLETED',
  failed: 'FAILED',
  cancelled: 'CANCELLED',
} as const satisfies Record<OperationStatus, WebCoreOperationStatus>;

const DELEGATION_STATE = {
  prepared: 'PREPARED',
  dispatched: 'DISPATCHED',
  reconciling: 'RECONCILING',
  unreachable: 'UNREACHABLE',
  completed: 'COMPLETED',
  failed: 'FAILED',
  cancelled: 'CANCELLED',
} as const satisfies Record<DelegationState, WebCoreDelegationState>;

const DELEGATION_RESOLUTION = {
  reply: 'REPLY',
  'executor-receipt': 'EXECUTOR_RECEIPT',
  'not-started': 'NOT_STARTED',
  unqueryable: 'UNQUERYABLE',
  restart: 'RESTART',
} as const satisfies Record<DelegationResolution, WebCoreDelegationResolution>;

const RELEASE_REASON = {
  'process-ended': 'PROCESS_ENDED',
  'child-terminal': 'CHILD_TERMINAL',
  drained: 'DRAINED',
  superseded: 'SUPERSEDED',
  expired: 'EXPIRED',
  revoked: 'REVOKED',
  'executor-lost': 'EXECUTOR_LOST',
} as const satisfies Record<
  DelegationLeaseReleaseReason,
  WebCoreLeaseReleaseReason
>;

const TERMINAL_OPERATION_STATUSES: WebCoreOperationStatus[] = [
  'COMPLETED',
  'FAILED',
  'CANCELLED',
];
const SETTLED_DELEGATION_STATES: WebCoreDelegationState[] = [
  'COMPLETED',
  'FAILED',
  'CANCELLED',
];

function fromDatabase<P extends string, D extends string>(
  map: Readonly<Record<P, D>>,
  value: D,
): P {
  const entries: [P, D][] = Object.entries<D>(map).filter(
    (entry): entry is [P, D] => entry[1] === value,
  );
  const entry = entries[0];
  if (!entry) throw new Error(`Unmapped database value ${value}.`);
  return entry[0];
}

const uuid = z.uuid();
const iso = (date: Date): string => date.toISOString();
const isoOrNull = (date: Date | null): string | null =>
  date === null ? null : date.toISOString();

function json(
  value: CanopyJsonValue,
  schema: z.ZodType<CanopyJsonValue> = CanopyJsonValueSchema,
): Prisma.InputJsonValue | typeof Prisma.JsonNull {
  const parsed = schema.parse(value);
  return parsed === null ? Prisma.JsonNull : parsed;
}

/** A nullable column: null is SQL NULL, never a JSON null. */
function jsonOrNull(
  value: CanopyJsonValue | null,
): Prisma.InputJsonValue | typeof Prisma.JsonNull | typeof Prisma.DbNull {
  return value === null ? Prisma.DbNull : json(value);
}

// ---------------------------------------------------------------------------
// Row to protocol record.

export interface WebCoreOperationView {
  readonly record: OperationRecord;
  readonly statusReason: string | null;
  readonly initiatorId: string | null;
  readonly definition: {
    readonly contentHash: string;
    readonly packageDigest: string | null;
  } | null;
  /** A cloud run's accepted start, as the run service recorded it. */
  readonly startParams: CanopyJsonValue | null;
  readonly retainUntil: string | null;
}

type OperationRow = WebCoreOperation & {
  parent: { externalId: string } | null;
};

function toOperationView(row: OperationRow): WebCoreOperationView {
  const status = fromDatabase(OPERATION_STATUS, row.status);
  const record = OperationRecordSchema.parse({
    operationId: row.externalId,
    kind: row.kind,
    status,
    revision: row.revision,
    parentOperationId: row.parent?.externalId ?? null,
    rootOperationId: row.rootExternalId,
    authorityId: row.authorityId,
    executionTargetId: row.executionTargetId,
    runtimeDelegationId: row.runtimeDelegationId,
    scope: row.scope,
    origin: row.origin,
    owner: { kind: row.ownerKind, id: row.ownerId },
    receipt: {
      idempotencyKey: row.idempotencyKey,
      acceptedAt: iso(row.createdAt),
      outcome: row.outcomeExpired
        ? 'expired'
        : isTerminalOperationStatus(status)
          ? 'recorded'
          : 'pending',
    },
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    completedAt: isoOrNull(row.completedAt),
    progress: row.progress,
    outcome: row.outcomeExpired ? null : row.outcome,
    error: row.error,
    cancellation: row.cancellation,
    restart: row.restart,
  });
  return {
    record,
    statusReason: row.statusReason,
    initiatorId: row.initiatorId,
    definition:
      row.definitionContentHash === null
        ? null
        : {
            contentHash: row.definitionContentHash,
            packageDigest: row.definitionPackageDigest,
          },
    startParams:
      row.startParams === null
        ? null
        : StartParamsSchema.parse(row.startParams),
    retainUntil: isoOrNull(row.retainUntil),
  };
}

function toExecutionTargetRecord(
  row: WebCoreExecutionTarget,
): ExecutionTargetRecord {
  return ExecutionTargetRecordSchema.parse({
    targetId: row.targetId,
    catalogKind: row.catalogKind,
    profile: row.profile,
    leaseBinding: row.leaseBinding,
    activationDelivery: row.activationDelivery,
    registeredAt: iso(row.registeredAt),
  });
}

const DELEGATION_INCLUDE = {
  parentOperation: { select: { externalId: true } },
  childOperation: { select: { externalId: true } },
  executionTarget: { select: { targetId: true } },
} as const;

function delegationQuery(): {
  include: typeof DELEGATION_INCLUDE & {
    leases: { select: { externalId: true; leaseEpoch: true } };
  };
} {
  return {
    include: {
      ...DELEGATION_INCLUDE,
      leases: { select: { externalId: true, leaseEpoch: true } },
    },
  };
}

function toDelegationRecord(
  row: WebCoreDelegation & {
    parentOperation: { externalId: string };
    childOperation: { externalId: string };
    executionTarget: { targetId: string };
    leases: { externalId: string; leaseEpoch: number }[];
  },
): DelegationRecord {
  const current = row.leases.find(
    (lease) => lease.leaseEpoch === row.leaseEpoch,
  );
  if (!current)
    throw new Error(`Delegation ${row.externalId} has no current lease.`);
  return DelegationRecordSchema.parse({
    delegationId: row.externalId,
    parentOperationId: row.parentOperation.externalId,
    childOperationId: row.childOperation.externalId,
    rootOperationId: row.rootExternalId,
    targetId: row.executionTarget.targetId,
    leaseId: current.externalId,
    operation: {
      name: row.operationName,
      version: row.operationVersion,
      idempotency: row.operationIdempotency,
    },
    idempotencyKey: row.idempotencyKey,
    executorKey: row.executorKey,
    activation: {
      delivery: row.activationDelivery,
      digest: row.activationDigest,
    },
    secrets: row.secrets,
    state: fromDatabase(DELEGATION_STATE, row.state),
    resolution:
      row.resolution === null
        ? null
        : fromDatabase(DELEGATION_RESOLUTION, row.resolution),
    createdAt: iso(row.createdAt),
    dispatchedAt: isoOrNull(row.dispatchedAt),
    settledAt: isoOrNull(row.settledAt),
    updatedAt: iso(row.updatedAt),
  });
}

/** A lease record plus the executor incarnation it was granted to. */
export interface WebCoreDelegationLeaseView {
  readonly record: DelegationLeaseRecord;
  readonly executor: {
    readonly coreSandboxId: string | null;
    readonly coreProcessId: string | null;
    readonly runnerDigest: string | null;
  };
}

function toLeaseView(
  row: WebCoreDelegationLease & { executionTarget: { targetId: string } },
): WebCoreDelegationLeaseView {
  return {
    record: DelegationLeaseRecordSchema.parse({
      leaseId: row.externalId,
      targetId: row.executionTarget.targetId,
      binding: row.binding,
      signal: row.signal,
      runEpoch: row.runEpoch,
      leaseEpoch: row.leaseEpoch,
      lastRenewal:
        row.lastRenewedAt === null || row.lastRenewedBy === null
          ? null
          : { renewedAt: iso(row.lastRenewedAt), renewedBy: row.lastRenewedBy },
      acquiredAt: iso(row.acquiredAt),
      renewAfterMs: row.renewAfterMs,
      ttlMs: row.ttlMs,
      expiresAt: isoOrNull(row.expiresAt),
      releasedAt: isoOrNull(row.releasedAt),
      releaseReason:
        row.releaseReason === null
          ? null
          : fromDatabase(RELEASE_REASON, row.releaseReason),
    }),
    executor: {
      coreSandboxId: row.coreSandboxId,
      coreProcessId: row.coreProcessId,
      runnerDigest: row.runnerDigest,
    },
  };
}

const LEASE_INCLUDE = {
  executionTarget: { select: { targetId: true } },
} as const;

/**
 * Wakes the streams following a run (`cloud-run-watch.ts`, CAN-6214) once
 * this transaction commits; Postgres sends nothing for one that rolls back.
 */
async function notifyRunChanged(
  tx: Prisma.TransactionClient,
  operationId: string,
): Promise<void> {
  await tx.$executeRaw(
    Prisma.sql`SELECT pg_notify(${WEB_CORE_RUN_CHANNEL}, ${operationId})`,
  );
}

// ---------------------------------------------------------------------------
// Operations.

export interface WebCoreOperationCreate {
  /** Generated when absent. */
  readonly operationId?: string;
  readonly kind: string;
  readonly status?: OperationStatus;
  readonly parentOperationId?: string;
  readonly scope: CanopyWorkspaceScope;
  readonly owner: OperationOwner;
  readonly origin: OperationOrigin;
  readonly initiatorId: string | null;
  readonly authorityId?: string | null;
  readonly receipt?: {
    readonly caller: string;
    readonly idempotencyKey: string;
    readonly fingerprint: string;
  };
  readonly definition?: {
    readonly contentHash: string;
    readonly packageDigest: string | null;
  };
  readonly startParams?: CanopyJsonValue;
  readonly now?: Date;
  /**
   * Runs in the insert's transaction before the row is written, and may
   * refuse it by throwing: a schedule's start takes its firing's row lock
   * here (CAN-5782).
   */
  readonly guard?: (tx: Prisma.TransactionClient) => Promise<void>;
}

/**
 * Records an accepted operation. A retry with the same receipt and
 * fingerprint returns the recorded operation (`created: false`); the same
 * receipt with another fingerprint is a conflict.
 */
export async function createWebCoreOperation(
  input: WebCoreOperationCreate,
): Promise<{ readonly operation: WebCoreOperationView; created: boolean }> {
  const kind = OperationKindSchema.parse(input.kind);
  const status = input.status ?? 'queued';
  if (isTerminalOperationStatus(status))
    throw new WebCoreRunRecordError(
      'invalid',
      'An operation is recorded before it ends.',
    );
  if (kind === WEB_CORE_PIPELINE_RUN_KIND && input.definition === undefined)
    throw new WebCoreRunRecordError(
      'invalid',
      'A cloud run records its pinned definition.',
    );
  const operationId = uuid.parse(input.operationId ?? randomUUID());
  const parent =
    input.parentOperationId === undefined
      ? null
      : await prisma.webCoreOperation.findUnique({
          where: { externalId: uuid.parse(input.parentOperationId) },
          select: { id: true, rootExternalId: true },
        });
  if (input.parentOperationId !== undefined && parent === null)
    throw new WebCoreRunRecordError(
      'not_found',
      'The parent operation is not recorded.',
    );
  const now = input.now ?? new Date();
  try {
    const create = (
      client: Pick<Prisma.TransactionClient, 'webCoreOperation'>,
    ) =>
      client.webCoreOperation.create({
        data: {
          externalId: operationId,
          kind,
          status: OPERATION_STATUS[status],
          parentId: parent?.id ?? null,
          rootExternalId: parent?.rootExternalId ?? operationId,
          authorityId: input.authorityId ?? null,
          scope: json(CanopyWorkspaceScopeSchema.parse(input.scope)),
          ownerKind: OperationOwnerSchema.parse(input.owner).kind,
          ownerId: input.owner.id,
          origin: json(OperationOriginSchema.parse(input.origin)),
          initiatorId: input.initiatorId,
          caller: input.receipt?.caller ?? null,
          idempotencyKey: input.receipt?.idempotencyKey ?? null,
          fingerprint: input.receipt?.fingerprint ?? null,
          definitionContentHash: input.definition?.contentHash ?? null,
          definitionPackageDigest: input.definition?.packageDigest ?? null,
          ...(input.startParams === undefined
            ? {}
            : { startParams: json(input.startParams, StartParamsSchema) }),
          createdAt: now,
          updatedAt: now,
        },
        include: { parent: { select: { externalId: true } } },
      });
    const { guard } = input;
    const row =
      guard === undefined
        ? await create(prisma)
        : await prisma.$transaction(async (tx) => {
            await guard(tx);
            return create(tx);
          });
    return { operation: toOperationView(row), created: true };
  } catch (error) {
    if (!isUniqueViolation(error) || input.receipt === undefined) throw error;
    const recorded = await prisma.webCoreOperation.findUnique({
      where: {
        caller_kind_idempotencyKey: {
          caller: input.receipt.caller,
          kind,
          idempotencyKey: input.receipt.idempotencyKey,
        },
      },
      include: { parent: { select: { externalId: true } } },
    });
    if (recorded === null) throw error;
    if (recorded.fingerprint !== input.receipt.fingerprint)
      throw new WebCoreRunRecordError(
        'conflict',
        'This idempotency key was used with other parameters.',
      );
    return { operation: toOperationView(recorded), created: false };
  }
}

/** The operation a retry receipt recorded, or null. */
export async function findWebCoreOperationByReceipt(receipt: {
  readonly caller: string;
  readonly kind: string;
  readonly idempotencyKey: string;
}): Promise<{
  readonly operation: WebCoreOperationView;
  readonly fingerprint: string;
} | null> {
  const row = await prisma.webCoreOperation.findUnique({
    where: { caller_kind_idempotencyKey: receipt },
    include: { parent: { select: { externalId: true } } },
  });
  if (row === null || row.fingerprint === null) return null;
  return { operation: toOperationView(row), fingerprint: row.fingerprint };
}

export async function getWebCoreOperation(
  operationId: string,
): Promise<WebCoreOperationView | null> {
  const parsed = uuid.safeParse(operationId);
  if (!parsed.success) return null;
  const row = await prisma.webCoreOperation.findUnique({
    where: { externalId: parsed.data },
    include: { parent: { select: { externalId: true } } },
  });
  return row === null ? null : toOperationView(row);
}

/** Locks an operation row for this transaction and reads its status. */
async function lockOperationStatus(
  tx: Prisma.TransactionClient,
  operationId: number,
): Promise<WebCoreOperationStatus> {
  await tx.$queryRaw(Prisma.sql`
    SELECT "id" FROM "web_core_operations" WHERE "id" = ${operationId} FOR UPDATE
  `);
  const { status } = await tx.webCoreOperation.findUniqueOrThrow({
    where: { id: operationId },
    select: { status: true },
  });
  return status;
}

/**
 * Cancels a cloud run nothing was dispatched for (CAN-6214): under a lock on
 * the run, which a dispatch takes too, it ends the run `cancelled` with its
 * cancellation only while no delegation names it as parent. `dispatched`
 * leaves it unchanged for whoever holds it; `ended` means it had ended.
 */
export async function cancelUndispatchedWebCoreRun(input: {
  readonly operationId: string;
  readonly cancellation: OperationCancellation;
  /** The revision the caller read; another answers `changed`. */
  readonly expectedRevision?: number;
  readonly now?: Date;
}): Promise<{
  readonly outcome: 'cancelled' | 'dispatched' | 'ended' | 'changed';
  readonly operation: WebCoreOperationView;
} | null> {
  const parsed = uuid.safeParse(input.operationId);
  if (!parsed.success) return null;
  const now = input.now ?? new Date();
  const cancellation = OperationCancellationSchema.parse(input.cancellation);
  return prisma.$transaction(async (tx) => {
    const run = await tx.webCoreOperation.findUnique({
      where: { externalId: parsed.data },
      select: { id: true, externalId: true },
    });
    if (run === null) return null;
    const status = await lockOperationStatus(tx, run.id);
    const read = async (): Promise<WebCoreOperationView> =>
      toOperationView(
        await tx.webCoreOperation.findUniqueOrThrow({
          where: { id: run.id },
          include: { parent: { select: { externalId: true } } },
        }),
      );
    if (TERMINAL_OPERATION_STATUSES.includes(status))
      return { outcome: 'ended', operation: await read() };
    const current = await read();
    if (
      input.expectedRevision !== undefined &&
      input.expectedRevision !== current.record.revision
    )
      return { outcome: 'changed', operation: current };
    const dispatched = await tx.webCoreDelegation.count({
      where: { parentOperationId: run.id },
    });
    if (dispatched > 0)
      return { outcome: 'dispatched', operation: await read() };
    const retainUntil = new Date(
      now.getTime() + WEB_CORE_RUN_RECORD_RETENTION_MS,
    );
    await tx.webCoreOperation.update({
      where: { id: run.id },
      data: {
        status: 'CANCELLED',
        statusReason: null,
        cancellation: json(cancellation),
        revision: { increment: 1 },
        completedAt: now,
        retainUntil,
        updatedAt: now,
      },
    });
    await notifyRunChanged(tx, run.externalId);
    return { outcome: 'cancelled', operation: await read() };
  });
}

/**
 * Abandons a cloud run its schedule's firing gave up on (CAN-6914): in one
 * transaction under the run's lock, which a dispatch takes too, it takes a
 * waiting admission entry out of the queue and ends the run `cancelled`.
 * It keeps the run when it is admitted, dispatched or ended other than
 * cancelled; a run an earlier call cancelled answers `cancelled` again.
 */
export async function abandonUnadmittedWebCoreRun(input: {
  readonly operationId: string;
  readonly cancellation: OperationCancellation;
  readonly now?: Date;
}): Promise<'cancelled' | 'kept'> {
  const parsed = uuid.safeParse(input.operationId);
  if (!parsed.success) return 'kept';
  const now = input.now ?? new Date();
  const cancellation = OperationCancellationSchema.parse(input.cancellation);
  return prisma.$transaction(async (tx) => {
    const run = await tx.webCoreOperation.findUnique({
      where: { externalId: parsed.data },
      select: { id: true, externalId: true },
    });
    if (run === null) return 'kept';
    const status = await lockOperationStatus(tx, run.id);
    if (TERMINAL_OPERATION_STATUSES.includes(status))
      return status === 'CANCELLED' ? 'cancelled' : 'kept';
    const dispatched = await tx.webCoreDelegation.count({
      where: { parentOperationId: run.id },
    });
    if (dispatched > 0) return 'kept';
    // Only a waiting entry leaves the queue: one admitted meanwhile keeps
    // the run, and nothing else is written.
    const entry = await tx.webCoreAdmissionQueueEntry.findUnique({
      where: { operationId: run.id },
      select: { state: true },
    });
    if (entry?.state === 'ADMITTED') return 'kept';
    if (entry?.state === 'WAITING') {
      const { count } = await tx.webCoreAdmissionQueueEntry.updateMany({
        where: { operationId: run.id, state: 'WAITING' },
        data: { state: 'RELEASED', releasedAt: now, updatedAt: now },
      });
      if (count === 0) return 'kept';
    }
    await tx.webCoreOperation.update({
      where: { id: run.id },
      data: {
        status: 'CANCELLED',
        statusReason: null,
        cancellation: json(cancellation),
        revision: { increment: 1 },
        completedAt: now,
        retainUntil: new Date(now.getTime() + WEB_CORE_RUN_RECORD_RETENTION_MS),
        updatedAt: now,
      },
    });
    await notifyRunChanged(tx, run.externalId);
    return 'cancelled';
  });
}

export interface WebCoreOperationUpdate {
  readonly operationId: string;
  readonly expectedRevision: number;
  readonly status: OperationStatus;
  readonly statusReason?: string | null;
  readonly progress?: number | null;
  readonly outcome?: CanopyJsonValue | null;
  readonly error?: OperationFailure | null;
  readonly cancellation?: OperationCancellation | null;
  /** Present when the change reports the executor's state. */
  readonly fence?: WebCoreLeaseFence;
  readonly now?: Date;
}

/**
 * Moves an operation at the revision the caller read. A terminal operation
 * never changes again; ending one starts its retention, for its artifacts
 * too, and makes its checkpoints due at once (CAN-6870).
 */
export async function updateWebCoreOperation(
  input: WebCoreOperationUpdate,
): Promise<WebCoreOperationView> {
  const now = input.now ?? new Date();
  const terminal = isTerminalOperationStatus(input.status);
  const retainUntil = terminal
    ? new Date(now.getTime() + WEB_CORE_RUN_RECORD_RETENTION_MS)
    : null;
  const write = async (
    tx: Prisma.TransactionClient,
    fencedOperationId: number | null,
  ): Promise<WebCoreOperationView> => {
    const operationId = uuid.safeParse(input.operationId);
    const current = operationId.success
      ? await tx.webCoreOperation.findUnique({
          where: { externalId: operationId.data },
          select: { id: true, externalId: true },
        })
      : null;
    if (current === null)
      throw new WebCoreRunRecordError('not_found', 'No such operation.');
    if (fencedOperationId !== null && fencedOperationId !== current.id)
      throw new WebCoreRunRecordError(
        'invalid',
        'The fence belongs to another operation.',
      );
    const { count } = await tx.webCoreOperation.updateMany({
      where: {
        id: current.id,
        revision: input.expectedRevision,
        status: { notIn: TERMINAL_OPERATION_STATUSES },
      },
      data: {
        status: OPERATION_STATUS[input.status],
        revision: { increment: 1 },
        updatedAt: now,
        ...(input.statusReason === undefined
          ? {}
          : { statusReason: input.statusReason }),
        ...(input.progress === undefined ? {} : { progress: input.progress }),
        ...(input.outcome === undefined
          ? {}
          : { outcome: jsonOrNull(input.outcome) }),
        ...(input.error === undefined
          ? {}
          : {
              error: jsonOrNull(
                input.error === null
                  ? null
                  : OperationFailureSchema.parse(input.error),
              ),
            }),
        ...(input.cancellation === undefined
          ? {}
          : {
              cancellation: jsonOrNull(
                input.cancellation === null
                  ? null
                  : OperationCancellationSchema.parse(input.cancellation),
              ),
            }),
        ...(terminal ? { completedAt: now, retainUntil } : {}),
      },
    });
    if (count === 0)
      throw new WebCoreRunRecordError(
        'conflict',
        'The operation changed or has ended.',
      );
    await notifyRunChanged(tx, current.externalId);
    if (terminal) {
      await tx.webCoreExecutionArtifact.updateMany({
        where: { operationId: current.id },
        data: { retainUntil, updatedAt: now },
      });
      // Nothing resumes an ended run, so its checkpoints are due now; the
      // retention sweep deletes them once the run's epochs are released.
      await tx.webCoreExecutionCheckpoint.updateMany({
        where: { operationId: current.id },
        data: { retainUntil: now, updatedAt: now },
      });
    }
    const row = await tx.webCoreOperation.findUniqueOrThrow({
      where: { id: current.id },
      include: { parent: { select: { externalId: true } } },
    });
    return toOperationView(row);
  };
  if (input.fence !== undefined)
    return withLeaseFence(input.fence, (tx, held) =>
      write(tx, held.parentOperationId),
    );
  return prisma.$transaction((tx) => write(tx, null));
}

// ---------------------------------------------------------------------------
// Execution targets.

/** Registers a target, or updates its descriptors and keeps its first registration time. */
export async function registerWebCoreExecutionTarget(
  registration: ExecutionTargetRegistration,
  now: Date = new Date(),
): Promise<ExecutionTargetRecord> {
  const target = ExecutionTargetRecordSchema.omit({
    registeredAt: true,
  }).parse(registration);
  const descriptors = {
    catalogKind: target.catalogKind,
    profile: target.profile,
    leaseBinding: target.leaseBinding,
    activationDelivery: target.activationDelivery,
  };
  const row = await prisma.webCoreExecutionTarget.upsert({
    where: { targetId: target.targetId },
    create: { targetId: target.targetId, ...descriptors, registeredAt: now },
    update: descriptors,
  });
  return toExecutionTargetRecord(row);
}

// ---------------------------------------------------------------------------
// Delegations and their leases.

export interface WebCoreDelegationPrepare {
  readonly parentOperationId: string;
  readonly childOperationId: string;
  /** Generated when absent. */
  readonly delegationId?: string;
  readonly dispatch: Omit<DelegationDispatchInput, 'delegationId' | 'leaseId'>;
  readonly terms: DelegationLeaseTerms;
  /** The primary run granting epoch 1. */
  readonly runEpoch: string;
  readonly now?: Date;
}

/**
 * Records a dispatch with its first lease epoch, before anything is sent to
 * the target, and points the child operation at it.
 */
export async function prepareWebCoreDelegation(
  input: WebCoreDelegationPrepare,
): Promise<{
  readonly delegation: DelegationRecord;
  readonly lease: WebCoreDelegationLeaseView;
}> {
  const now = input.now ?? new Date();
  const delegationId = uuid.parse(input.delegationId ?? randomUUID());
  const secrets = z
    .array(DelegationSecretFingerprintSchema)
    .parse(input.dispatch.secrets);
  return prisma.$transaction(async (tx) => {
    const [parent, child, target] = await Promise.all([
      tx.webCoreOperation.findUnique({
        where: { externalId: uuid.parse(input.parentOperationId) },
        select: { id: true, rootExternalId: true },
      }),
      tx.webCoreOperation.findUnique({
        where: { externalId: uuid.parse(input.childOperationId) },
        select: { id: true, parentId: true },
      }),
      tx.webCoreExecutionTarget.findUnique({
        where: { targetId: input.dispatch.targetId },
      }),
    ]);
    if (parent === null || child === null || target === null)
      throw new WebCoreRunRecordError(
        'not_found',
        'The parent, child or target is not recorded.',
      );
    if (child.parentId !== parent.id)
      throw new WebCoreRunRecordError(
        'invalid',
        'The child operation belongs to another parent.',
      );
    // Read under a lock on the parent, so a cancel that ends a run nothing
    // dispatched (`cancelUndispatchedWebCoreRun`) and this dispatch
    // serialize: one of them sees the other.
    const locked = await lockOperationStatus(tx, parent.id);
    if (TERMINAL_OPERATION_STATUSES.includes(locked))
      throw new WebCoreRunRecordError(
        'conflict',
        'An operation that has ended dispatches nothing.',
      );
    if (target.leaseBinding !== input.terms.binding)
      throw new WebCoreRunRecordError(
        'invalid',
        "The lease terms do not match the target's binding.",
      );
    const created = await tx.webCoreDelegation.create({
      data: {
        externalId: delegationId,
        parentOperationId: parent.id,
        childOperationId: child.id,
        rootExternalId: parent.rootExternalId,
        executionTargetId: target.id,
        operationName: OperationKindSchema.parse(input.dispatch.operation.name),
        operationVersion: input.dispatch.operation.version,
        operationIdempotency: input.dispatch.operation.idempotency,
        idempotencyKey: input.dispatch.idempotencyKey,
        executorKey: input.dispatch.executorKey,
        activationDelivery: input.dispatch.activation.delivery,
        activationDigest: input.dispatch.activation.digest,
        secrets: json(secrets),
        leaseEpoch: 1,
        createdAt: now,
        updatedAt: now,
      },
    });
    const lease = await tx.webCoreDelegationLease.create({
      data: leaseData(
        created.id,
        target.id,
        1,
        input.terms,
        input.runEpoch,
        now,
      ),
      include: LEASE_INCLUDE,
    });
    // Conditional on the child still being live, so a cancellation racing
    // this dispatch rolls the delegation and its lease back.
    const { count } = await tx.webCoreOperation.updateMany({
      where: { id: child.id, status: { notIn: TERMINAL_OPERATION_STATUSES } },
      data: {
        executionTargetId: target.targetId,
        runtimeDelegationId: delegationId,
        revision: { increment: 1 },
        updatedAt: now,
      },
    });
    if (count === 0)
      throw new WebCoreRunRecordError(
        'conflict',
        'An operation that has ended is not dispatched.',
      );
    const delegation = await tx.webCoreDelegation.findUniqueOrThrow({
      where: { id: created.id },
      ...delegationQuery(),
    });
    return {
      delegation: toDelegationRecord(delegation),
      lease: toLeaseView(lease),
    };
  });
}

function leaseData(
  delegationId: number,
  executionTargetId: number,
  leaseEpoch: number,
  terms: DelegationLeaseTerms,
  runEpoch: string,
  now: Date,
): Prisma.WebCoreDelegationLeaseUncheckedCreateInput {
  return {
    externalId: randomUUID(),
    delegationId,
    executionTargetId,
    binding: terms.binding,
    signal: terms.signal,
    runEpoch,
    leaseEpoch,
    acquiredAt: now,
    renewAfterMs: terms.renewAfterMs,
    ttlMs: terms.ttlMs,
    expiresAt:
      terms.ttlMs === null ? null : new Date(now.getTime() + terms.ttlMs),
    createdAt: now,
    updatedAt: now,
  };
}

export async function getWebCoreDelegation(delegationId: string): Promise<{
  readonly delegation: DelegationRecord;
  readonly lease: WebCoreDelegationLeaseView;
} | null> {
  const parsed = uuid.safeParse(delegationId);
  if (!parsed.success) return null;
  const row = await prisma.webCoreDelegation.findUnique({
    where: { externalId: parsed.data },
    ...delegationQuery(),
  });
  if (row === null) return null;
  const lease = await prisma.webCoreDelegationLease.findUniqueOrThrow({
    where: {
      delegationId_leaseEpoch: {
        delegationId: row.id,
        leaseEpoch: row.leaseEpoch,
      },
    },
    include: LEASE_INCLUDE,
  });
  return { delegation: toDelegationRecord(row), lease: toLeaseView(lease) };
}

interface HeldLease {
  readonly delegationId: number;
  readonly parentOperationId: number;
  readonly lease: WebCoreDelegationLease;
}

/**
 * Runs `write` in a transaction holding the delegation row, only while the
 * fence's epoch is the current one and unreleased. A grant takes the same
 * row lock, so no write lands after the epoch it presented is replaced.
 */
async function withLeaseFence<T>(
  fence: WebCoreLeaseFence,
  write: (tx: Prisma.TransactionClient, held: HeldLease) => Promise<T>,
): Promise<T> {
  const delegationId = uuid.safeParse(fence.delegationId);
  if (!delegationId.success)
    throw new WebCoreRunRecordError('not_found', 'No such delegation.');
  return prisma.$transaction(async (tx) => {
    const locked = await lockDelegation(tx, delegationId.data);
    if (fence.leaseEpoch !== locked.leaseEpoch)
      throw new WebCoreStaleLeaseEpochError(
        fence,
        fence.leaseEpoch < locked.leaseEpoch ? 'superseded' : 'unknown',
        locked.leaseEpoch,
      );
    const lease = await tx.webCoreDelegationLease.findUniqueOrThrow({
      where: {
        delegationId_leaseEpoch: {
          delegationId: locked.id,
          leaseEpoch: locked.leaseEpoch,
        },
      },
    });
    if (lease.releasedAt !== null)
      throw new WebCoreStaleLeaseEpochError(
        fence,
        'released',
        locked.leaseEpoch,
      );
    return write(tx, {
      delegationId: locked.id,
      parentOperationId: locked.parentOperationId,
      lease,
    });
  });
}

const LockedDelegationRowSchema = z.object({
  id: z.number().int(),
  lease_epoch: z.number().int(),
  parent_operation_id: z.number().int(),
  state: z.string(),
});

async function lockDelegation(
  tx: Prisma.TransactionClient,
  externalId: string,
): Promise<{
  id: number;
  leaseEpoch: number;
  parentOperationId: number;
  settled: boolean;
}> {
  const rows: unknown = await tx.$queryRaw(Prisma.sql`
    SELECT "id", "lease_epoch", "parent_operation_id", "state"::text AS "state"
    FROM "web_core_delegations"
    WHERE "external_id" = ${externalId}::uuid
    FOR UPDATE
  `);
  const row = z.array(LockedDelegationRowSchema).parse(rows)[0];
  if (row === undefined)
    throw new WebCoreRunRecordError('not_found', 'No such delegation.');
  return {
    id: row.id,
    leaseEpoch: row.lease_epoch,
    parentOperationId: row.parent_operation_id,
    settled: SETTLED_DELEGATION_STATES.some((state) => state === row.state),
  };
}

export interface WebCoreLeaseGrant {
  readonly delegationId: string;
  /** The epoch the caller read; a concurrent grant makes this one stale. */
  readonly expectedEpoch: number;
  readonly terms: DelegationLeaseTerms;
  readonly runEpoch: string;
  readonly now?: Date;
}

/**
 * Grants the next lease epoch to a new executor incarnation (deadline
 * rollover, restore after sandbox loss, re-grant after expiry). The held
 * epoch is released as `superseded`. Two primaries that read the same epoch
 * never both grant: the second is stale.
 */
export async function grantWebCoreLeaseEpoch(
  input: WebCoreLeaseGrant,
): Promise<WebCoreDelegationLeaseView> {
  const now = input.now ?? new Date();
  const delegationId = uuid.safeParse(input.delegationId);
  if (!delegationId.success)
    throw new WebCoreRunRecordError('not_found', 'No such delegation.');
  return prisma.$transaction(async (tx) => {
    const locked = await lockDelegation(tx, delegationId.data);
    if (locked.leaseEpoch !== input.expectedEpoch)
      throw new WebCoreStaleLeaseEpochError(
        { delegationId: input.delegationId, leaseEpoch: input.expectedEpoch },
        input.expectedEpoch < locked.leaseEpoch ? 'superseded' : 'unknown',
        locked.leaseEpoch,
      );
    if (locked.settled)
      throw new WebCoreRunRecordError(
        'conflict',
        'A settled delegation is not granted again.',
      );
    const held = await tx.webCoreDelegationLease.findUniqueOrThrow({
      where: {
        delegationId_leaseEpoch: {
          delegationId: locked.id,
          leaseEpoch: locked.leaseEpoch,
        },
      },
    });
    if (held.releasedAt === null)
      await tx.webCoreDelegationLease.update({
        where: { id: held.id },
        data: { releasedAt: now, releaseReason: 'SUPERSEDED', updatedAt: now },
      });
    await revokeRunnerCredentials(tx, held.id, 'SUPERSEDED', now);
    const next = locked.leaseEpoch + 1;
    const lease = await tx.webCoreDelegationLease.create({
      data: leaseData(
        locked.id,
        held.executionTargetId,
        next,
        input.terms,
        input.runEpoch,
        now,
      ),
      include: LEASE_INCLUDE,
    });
    await tx.webCoreDelegation.update({
      where: { id: locked.id },
      data: { leaseEpoch: next, updatedAt: now },
    });
    return toLeaseView(lease);
  });
}

/**
 * Records the incarnation an epoch was granted to. It is set once: an epoch
 * never moves to another sandbox, process or runner bundle.
 */
export async function bindWebCoreLeaseExecutor(
  fence: WebCoreLeaseFence,
  executor: {
    readonly coreSandboxId: string;
    readonly coreProcessId: string | null;
    readonly runnerDigest: string;
  },
  now: Date = new Date(),
): Promise<WebCoreDelegationLeaseView> {
  return withLeaseFence(fence, async (tx, held) => {
    const bound = held.lease;
    const conflicts =
      (bound.coreSandboxId !== null &&
        bound.coreSandboxId !== executor.coreSandboxId) ||
      (bound.coreProcessId !== null &&
        executor.coreProcessId !== null &&
        bound.coreProcessId !== executor.coreProcessId) ||
      (bound.runnerDigest !== null &&
        bound.runnerDigest !== executor.runnerDigest);
    if (conflicts)
      throw new WebCoreRunRecordError(
        'conflict',
        'This lease epoch is bound to another executor.',
      );
    const lease = await tx.webCoreDelegationLease.update({
      where: { id: bound.id },
      data: {
        coreSandboxId: executor.coreSandboxId,
        coreProcessId: executor.coreProcessId ?? bound.coreProcessId,
        runnerDigest: executor.runnerDigest,
        updatedAt: now,
      },
      include: LEASE_INCLUDE,
    });
    return toLeaseView(lease);
  });
}

/**
 * The primary's renewal: extends the TTL from now and records the actor. An
 * expired lease is not renewed; the primary grants a new epoch instead.
 */
export async function renewWebCoreLease(
  fence: WebCoreLeaseFence,
  renewedBy: string,
  now: Date = new Date(),
): Promise<WebCoreDelegationLeaseView> {
  const actor = z.string().min(1).max(512).parse(renewedBy);
  return withLeaseFence(fence, async (tx, held) => {
    const { lease } = held;
    if (lease.expiresAt !== null && lease.expiresAt <= now)
      throw new WebCoreStaleLeaseEpochError(fence, 'expired', lease.leaseEpoch);
    const renewed = await tx.webCoreDelegationLease.update({
      where: { id: lease.id },
      data: {
        expiresAt:
          lease.ttlMs === null ? null : new Date(now.getTime() + lease.ttlMs),
        lastRenewedAt: now,
        lastRenewedBy: actor,
        updatedAt: now,
      },
      include: LEASE_INCLUDE,
    });
    return toLeaseView(renewed);
  });
}

/**
 * Revokes the runner credentials still open on a lease (CAN-6170), in the
 * transaction that ends its epoch, so no credential outlives its incarnation.
 */
async function revokeRunnerCredentials(
  tx: Prisma.TransactionClient,
  leaseId: number,
  reason: WebCoreLeaseReleaseReason,
  now: Date,
): Promise<void> {
  await tx.webCoreRunnerCredential.updateMany({
    where: { leaseId, revokedAt: null },
    data: { revokedAt: now, revokeReason: reason, updatedAt: now },
  });
}

/**
 * Ends the current epoch and revokes its runner credentials. `superseded` is
 * recorded only by a grant.
 */
export async function releaseWebCoreLease(
  fence: WebCoreLeaseFence,
  reason: Exclude<DelegationLeaseReleaseReason, 'superseded'>,
  now: Date = new Date(),
): Promise<WebCoreDelegationLeaseView> {
  return withLeaseFence(fence, async (tx, held) => {
    await revokeRunnerCredentials(
      tx,
      held.lease.id,
      RELEASE_REASON[reason],
      now,
    );
    const lease = await tx.webCoreDelegationLease.update({
      where: { id: held.lease.id },
      data: {
        releasedAt: now,
        releaseReason: RELEASE_REASON[reason],
        updatedAt: now,
      },
      include: LEASE_INCLUDE,
    });
    return toLeaseView(lease);
  });
}

export interface WebCoreRunnerCredentialIssue {
  /** The `credentialId` the runner's token carries. */
  readonly credentialId: string;
  readonly tokenSha256: string;
  readonly expiresAt: Date;
}

/**
 * Records a runner credential for the fence's epoch (CAN-6170), only while
 * that epoch is current and unreleased. A credential issued again for the
 * same epoch, as when provisioning retries, revokes the one before it.
 */
export async function issueWebCoreRunnerCredential(
  fence: WebCoreLeaseFence,
  issue: WebCoreRunnerCredentialIssue,
  now: Date = new Date(),
): Promise<void> {
  const credentialId = uuid.parse(issue.credentialId);
  const tokenSha256 = z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .parse(issue.tokenSha256);
  if (issue.expiresAt <= now)
    throw new WebCoreRunRecordError(
      'invalid',
      'A runner credential must expire after it is issued.',
    );
  await withLeaseFence(fence, async (tx, held) => {
    await revokeRunnerCredentials(tx, held.lease.id, 'REVOKED', now);
    await tx.webCoreRunnerCredential.create({
      data: {
        externalId: credentialId,
        delegationId: held.delegationId,
        leaseId: held.lease.id,
        leaseEpoch: held.lease.leaseEpoch,
        tokenSha256,
        issuedAt: now,
        expiresAt: issue.expiresAt,
        createdAt: now,
        updatedAt: now,
      },
    });
  });
}

/**
 * One secret the web core read for a runner incarnation (CAN-6215): its
 * variable name and binding fingerprint, never its value.
 */
export interface WebCoreExecutionSecretReadInput {
  readonly name: string;
  readonly fingerprint: string;
  readonly source: 'environment' | 'linear';
  /** The cloud Environment scope that supplied it; null for an integration. */
  readonly scopeKey: string | null;
}

export interface WebCoreExecutionSecretReadBatch {
  readonly credentialId: string;
  readonly grantId: string;
  readonly audience: { readonly operation: string; readonly key: string };
  readonly reads: readonly WebCoreExecutionSecretReadInput[];
}

const SecretReadSchema = z.strictObject({
  name: z.string().min(1).max(256),
  fingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  source: z.enum(['environment', 'linear']),
  scopeKey: z.string().min(1).max(128).nullable(),
});

/**
 * Records which secrets were read for an incarnation, through the lease
 * fence: only while the epoch is current, and only for a credential of that
 * epoch that is not revoked, so a superseded incarnation is never staged.
 */
export async function recordWebCoreExecutionSecretReads(
  fence: WebCoreLeaseFence,
  batch: WebCoreExecutionSecretReadBatch,
  now: Date = new Date(),
): Promise<void> {
  const credentialId = uuid.parse(batch.credentialId);
  const grantId = uuid.parse(batch.grantId);
  const reads = z.array(SecretReadSchema).max(64).parse(batch.reads);
  await withLeaseFence(fence, async (tx, held) => {
    const credential = await tx.webCoreRunnerCredential.findFirst({
      where: {
        externalId: credentialId,
        leaseId: held.lease.id,
        revokedAt: null,
      },
      select: { id: true },
    });
    if (credential === null)
      throw new WebCoreRunRecordError(
        'conflict',
        "The runner credential is not this epoch's, or is revoked.",
      );
    if (reads.length === 0) return;
    await tx.webCoreExecutionSecretRead.createMany({
      data: reads.map((read) => ({
        delegationId: held.delegationId,
        leaseEpoch: held.lease.leaseEpoch,
        credentialId,
        grantId,
        audienceOperation: batch.audience.operation,
        audienceKey: batch.audience.key,
        name: read.name,
        fingerprint: read.fingerprint,
        source: read.source === 'linear' ? 'LINEAR' : 'ENVIRONMENT',
        scopeKey: read.scopeKey,
        readAt: now,
        createdAt: now,
        updatedAt: now,
      })),
    });
  });
}

/** A runner credential as the relay client checks it on attach. */
export interface WebCoreRunnerCredentialRecord {
  readonly credentialId: string;
  readonly delegationId: string;
  readonly leaseEpoch: number;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  /** The delegation's current epoch, and whether that lease has ended. */
  readonly currentLeaseEpoch: number;
  readonly currentLeaseReleased: boolean;
}

export async function getWebCoreRunnerCredential(
  credentialId: string,
): Promise<WebCoreRunnerCredentialRecord | null> {
  const parsed = uuid.safeParse(credentialId);
  if (!parsed.success) return null;
  const row = await prisma.webCoreRunnerCredential.findUnique({
    where: { externalId: parsed.data },
    include: {
      delegation: {
        select: {
          externalId: true,
          leaseEpoch: true,
          leases: {
            where: { releasedAt: null },
            select: { leaseEpoch: true },
          },
        },
      },
    },
  });
  if (row === null) return null;
  const { delegation } = row;
  return {
    credentialId: row.externalId,
    delegationId: delegation.externalId,
    leaseEpoch: row.leaseEpoch,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    currentLeaseEpoch: delegation.leaseEpoch,
    currentLeaseReleased: !delegation.leases.some(
      (lease) => lease.leaseEpoch === delegation.leaseEpoch,
    ),
  };
}

/**
 * Moves a delegation as its executor reports. A settled delegation never
 * changes again.
 */
export async function recordWebCoreDelegationState(
  fence: WebCoreLeaseFence,
  change: {
    readonly state: DelegationState;
    readonly resolution: DelegationResolution | null;
  },
  now: Date = new Date(),
): Promise<DelegationRecord> {
  return withLeaseFence(fence, async (tx, held) => {
    const settles = SETTLED_DELEGATION_STATES.some(
      (state) => state === DELEGATION_STATE[change.state],
    );
    const { count } = await tx.webCoreDelegation.updateMany({
      where: {
        id: held.delegationId,
        state: { notIn: SETTLED_DELEGATION_STATES },
      },
      data: {
        state: DELEGATION_STATE[change.state],
        resolution:
          change.resolution === null
            ? null
            : DELEGATION_RESOLUTION[change.resolution],
        updatedAt: now,
        ...(settles ? { settledAt: now } : {}),
      },
    });
    if (count === 0)
      throw new WebCoreRunRecordError(
        'conflict',
        'A settled delegation does not change.',
      );
    if (change.state === 'dispatched')
      await tx.webCoreDelegation.updateMany({
        where: { id: held.delegationId, dispatchedAt: null },
        data: { dispatchedAt: now },
      });
    const row = await tx.webCoreDelegation.findUniqueOrThrow({
      where: { id: held.delegationId },
      ...delegationQuery(),
    });
    return toDelegationRecord(row);
  });
}

// ---------------------------------------------------------------------------
// The execution event log, artifacts and checkpoints.

export interface WebCoreExecutionEventInput {
  readonly sourceEventId: string;
  readonly type: string;
  readonly jobId?: string | null;
  readonly stepId?: string | null;
  readonly stepLogIndex?: number | null;
  readonly payload: CanopyJsonValue;
  readonly occurredAt: Date;
}

const EventInputSchema = z.object({
  sourceEventId: z.string().min(1).max(512),
  type: z.string().min(1).max(128),
  jobId: z.string().min(1).max(512).nullish(),
  stepId: z.string().min(1).max(512).nullish(),
  stepLogIndex: z.number().int().min(0).nullish(),
});

/**
 * Appends a batch of the executor's events to its run's log, in order.
 * Events already recorded for this source runtime and epoch are skipped, so
 * a replay after a lost reply is safe.
 */
export async function appendWebCoreExecutionEvents(
  fence: WebCoreLeaseFence,
  sourceRuntime: string,
  events: readonly WebCoreExecutionEventInput[],
): Promise<{
  readonly appended: { sourceEventId: string; sequence: bigint }[];
  readonly duplicates: string[];
}> {
  const runtime = z.string().min(1).max(512).parse(sourceRuntime);
  if (events.length > WEB_CORE_EVENT_APPEND_MAX)
    throw new WebCoreRunRecordError(
      'invalid',
      `Append at most ${String(WEB_CORE_EVENT_APPEND_MAX)} events at a time.`,
    );
  for (const event of events) EventInputSchema.parse(event);
  return withLeaseFence(fence, async (tx, held) => {
    const recorded = await tx.webCoreExecutionEvent.findMany({
      where: {
        delegationId: held.delegationId,
        sourceRuntime: runtime,
        leaseEpoch: held.lease.leaseEpoch,
        sourceEventId: { in: events.map((event) => event.sourceEventId) },
      },
      select: { sourceEventId: true },
    });
    const seen = new Set(recorded.map((event) => event.sourceEventId));
    const duplicates: string[] = [];
    const fresh: WebCoreExecutionEventInput[] = [];
    for (const event of events) {
      if (seen.has(event.sourceEventId)) duplicates.push(event.sourceEventId);
      else {
        seen.add(event.sourceEventId);
        fresh.push(event);
      }
    }
    if (fresh.length === 0) return { appended: [], duplicates };
    const { lastEventSequence, externalId } = await tx.webCoreOperation.update({
      where: { id: held.parentOperationId },
      data: { lastEventSequence: { increment: fresh.length } },
      select: { lastEventSequence: true, externalId: true },
    });
    await notifyRunChanged(tx, externalId);
    const first = lastEventSequence - BigInt(fresh.length) + BigInt(1);
    const appended = fresh.map((event, index) => ({
      sourceEventId: event.sourceEventId,
      sequence: first + BigInt(index),
    }));
    await tx.webCoreExecutionEvent.createMany({
      data: fresh.map((event, index) => ({
        operationId: held.parentOperationId,
        delegationId: held.delegationId,
        leaseEpoch: held.lease.leaseEpoch,
        sequence: first + BigInt(index),
        sourceRuntime: runtime,
        sourceEventId: event.sourceEventId,
        type: event.type,
        jobId: event.jobId ?? null,
        stepId: event.stepId ?? null,
        stepLogIndex: event.stepLogIndex ?? null,
        payload: json(event.payload, WebCoreEventPayloadSchema),
        occurredAt: event.occurredAt,
      })),
    });
    return { appended, duplicates };
  });
}

/**
 * The last event a source runtime recorded under the fence's epoch whose
 * source event id starts with `prefix`, by log order: where a reopened
 * stream resumes (CAN-6170). Null when it recorded none.
 */
export async function lastWebCoreExecutionEventFrom(
  fence: WebCoreLeaseFence,
  sourceRuntime: string,
  prefix: string,
): Promise<{ sourceEventId: string; payload: CanopyJsonValue } | null> {
  const delegationId = uuid.safeParse(fence.delegationId);
  if (!delegationId.success) return null;
  const row = await prisma.webCoreExecutionEvent.findFirst({
    where: {
      delegation: { externalId: delegationId.data },
      leaseEpoch: fence.leaseEpoch,
      sourceRuntime,
      sourceEventId: { startsWith: prefix },
    },
    orderBy: { sequence: 'desc' },
    select: { sourceEventId: true, payload: true },
  });
  return row === null
    ? null
    : {
        sourceEventId: row.sourceEventId,
        payload: WebCoreEventPayloadSchema.parse(row.payload),
      };
}

/**
 * The highest step log index the fence's run recorded for one step, across
 * every epoch: a step's log continues where the last incarnation left it
 * (CAN-6170). Null when it recorded none.
 */
export async function maxWebCoreStepLogIndex(
  fence: WebCoreLeaseFence,
  jobId: string,
  stepId: string,
): Promise<number | null> {
  const delegationId = uuid.safeParse(fence.delegationId);
  if (!delegationId.success) return null;
  const delegation = await prisma.webCoreDelegation.findUnique({
    where: { externalId: delegationId.data },
    select: { parentOperationId: true },
  });
  if (delegation === null) return null;
  const { _max } = await prisma.webCoreExecutionEvent.aggregate({
    where: { operationId: delegation.parentOperationId, jobId, stepId },
    _max: { stepLogIndex: true },
  });
  return _max.stepLogIndex;
}

export interface WebCoreExecutionEventRecord {
  readonly sequence: bigint;
  readonly delegationId: string;
  readonly leaseEpoch: number;
  readonly sourceRuntime: string;
  readonly sourceEventId: string;
  readonly type: string;
  readonly jobId: string | null;
  readonly stepId: string | null;
  readonly stepLogIndex: number | null;
  readonly payload: CanopyJsonValue;
  readonly occurredAt: string;
}

/** Reads a run's events after a sequence, in order. */
export async function listWebCoreExecutionEvents(
  operationId: string,
  afterSequence: bigint,
  limit: number,
): Promise<WebCoreExecutionEventRecord[]> {
  const parsed = uuid.safeParse(operationId);
  if (!parsed.success) return [];
  const rows = await prisma.webCoreExecutionEvent.findMany({
    where: {
      operation: { externalId: parsed.data },
      sequence: { gt: afterSequence },
    },
    orderBy: { sequence: 'asc' },
    take: Math.max(1, Math.min(limit, WEB_CORE_EVENT_APPEND_MAX)),
    include: { delegation: { select: { externalId: true } } },
  });
  return rows.map(toEventRecord);
}

function toEventRecord(
  row: WebCoreExecutionEvent & { delegation: { externalId: string } },
): WebCoreExecutionEventRecord {
  return {
    sequence: row.sequence,
    delegationId: row.delegation.externalId,
    leaseEpoch: row.leaseEpoch,
    sourceRuntime: row.sourceRuntime,
    sourceEventId: row.sourceEventId,
    type: row.type,
    jobId: row.jobId,
    stepId: row.stepId,
    stepLogIndex: row.stepLogIndex,
    payload: WebCoreEventPayloadSchema.parse(row.payload),
    occurredAt: iso(row.occurredAt),
  };
}

// ---------------------------------------------------------------------------
// Cloud run reads (CAN-6214, plan CP-21): what the web core serves a run's
// clients from. Callers check the caller may read the run first.

/** Where a run list page continues: after this run, newest first. */
export interface WebCoreRunListPosition {
  readonly createdAt: Date;
  readonly operationId: string;
}

/**
 * Cloud runs of the given owners, newest first (by creation, then id),
 * after `after` when given. `definitionId` narrows to one workflow.
 */
/**
 * The child runs a run's `run-pipeline` steps started (CAN-6868): its
 * `core.pipeline.run` operations whose parent is the run, oldest first.
 */
export async function listWebCoreChildRuns(
  operationId: string,
): Promise<WebCoreOperationView[]> {
  const parsed = uuid.safeParse(operationId);
  if (!parsed.success) return [];
  // Every child, a page at a time: ending a run's children must see them all.
  const views: WebCoreOperationView[] = [];
  let after: number | undefined;
  for (;;) {
    const rows = await prisma.webCoreOperation.findMany({
      where: {
        kind: WEB_CORE_PIPELINE_RUN_KIND,
        parent: { externalId: parsed.data },
        ...(after === undefined ? {} : { id: { gt: after } }),
      },
      orderBy: { id: 'asc' },
      take: CHILD_RUNS_PAGE,
      include: { parent: { select: { externalId: true } } },
    });
    views.push(...rows.map(toOperationView));
    if (rows.length < CHILD_RUNS_PAGE) return views;
    after = rows.at(-1)?.id;
  }
}

/**
 * How many delegated child runs (CAN-6868 part 3, `own_sandbox`) of the
 * tree rooted at `rootOperationId` have not ended.
 */
export async function countLiveWebCoreDelegatedRuns(
  rootOperationId: string,
): Promise<number> {
  const parsed = uuid.safeParse(rootOperationId);
  if (!parsed.success) return 0;
  return prisma.webCoreOperation.count({
    where: {
      kind: WEB_CORE_PIPELINE_RUN_KIND,
      rootExternalId: parsed.data,
      status: { notIn: TERMINAL_OPERATION_STATUSES },
      startParams: { path: ['child', 'placement'], equals: 'own_sandbox' },
    },
  });
}

/** How many child runs one read of a run's children takes. */
const CHILD_RUNS_PAGE = 1024;

/**
 * Pins a child run's definition hash once a guarded read of it gives one,
 * in place of the placeholder it was recorded with (CAN-6868). Only the
 * placeholder is replaced; a pinned hash never changes.
 */
export async function pinWebCoreChildRunDefinition(
  operationId: string,
  placeholder: string,
  contentHash: string,
): Promise<void> {
  const parsed = uuid.safeParse(operationId);
  if (!parsed.success) return;
  await prisma.webCoreOperation.updateMany({
    where: {
      externalId: parsed.data,
      kind: WEB_CORE_PIPELINE_RUN_KIND,
      definitionContentHash: placeholder,
    },
    data: { definitionContentHash: contentHash },
  });
}

export async function listWebCoreRunOperations(query: {
  readonly owners: readonly OperationOwner[];
  readonly statuses?: readonly OperationStatus[];
  readonly definitionId?: string;
  readonly after?: WebCoreRunListPosition;
  readonly limit: number;
}): Promise<WebCoreOperationView[]> {
  if (query.owners.length === 0) return [];
  return listRunPage(query, {
    OR: query.owners.map((owner) => ({
      ownerKind: owner.kind,
      ownerId: owner.id,
    })),
  });
}

/**
 * Cloud runs for an administrator (CAN-6377), newest first, across every
 * owner: narrowed to a person's runs (their Personal runs and every run they
 * started), an organization's runs, a status and a pipeline.
 */
export function listWebCoreRunOperationsForAdmin(query: {
  readonly principalId?: string;
  readonly organizationId?: string;
  readonly statuses?: readonly OperationStatus[];
  readonly definitionId?: string;
  readonly after?: WebCoreRunListPosition;
  readonly limit: number;
}): Promise<WebCoreOperationView[]> {
  return listRunPage(query, {
    ...(query.principalId === undefined
      ? {}
      : {
          OR: [
            { ownerKind: 'principal', ownerId: query.principalId },
            { initiatorId: query.principalId },
          ],
        }),
    ...(query.organizationId === undefined
      ? {}
      : { ownerKind: 'organization', ownerId: query.organizationId }),
  });
}

async function listRunPage(
  query: {
    readonly statuses?: readonly OperationStatus[];
    readonly definitionId?: string;
    readonly after?: WebCoreRunListPosition;
    readonly limit: number;
  },
  whose: Prisma.WebCoreOperationWhereInput,
): Promise<WebCoreOperationView[]> {
  const after =
    query.after === undefined ? null : uuid.safeParse(query.after.operationId);
  if (after !== null && !after.success) return [];
  const rows = await prisma.webCoreOperation.findMany({
    where: {
      kind: WEB_CORE_PIPELINE_RUN_KIND,
      AND: [
        whose,
        ...(query.statuses === undefined
          ? []
          : [
              {
                status: {
                  in: query.statuses.map((status) => OPERATION_STATUS[status]),
                },
              },
            ]),
        ...(query.definitionId === undefined
          ? []
          : [
              {
                // A child run names its workflow by the id its runner read
                // it as (CAN-6868); only a child's start has `pipelineId`.
                OR: [
                  {
                    startParams: {
                      path: ['definitionId'],
                      equals: query.definitionId,
                    },
                  },
                  {
                    startParams: {
                      path: ['pipelineId'],
                      equals: query.definitionId,
                    },
                  },
                ],
              },
            ]),
        ...(query.after === undefined || after === null
          ? []
          : [
              {
                OR: [
                  { createdAt: { lt: query.after.createdAt } },
                  {
                    createdAt: query.after.createdAt,
                    externalId: { lt: after.data },
                  },
                ],
              },
            ]),
      ],
    },
    orderBy: [{ createdAt: 'desc' }, { externalId: 'desc' }],
    take: Math.max(1, Math.min(query.limit, 500)),
    include: { parent: { select: { externalId: true } } },
  });
  return rows.map(toOperationView);
}

/**
 * The events in which a run's runner reported the run as a whole: an
 * `execution` item, or a read of the run (`refresh` after a lost cursor,
 * `detail` after a lifecycle item) that the events ingest recorded.
 */
export const WEB_CORE_RUN_REPORT_TYPES = [
  'execution',
  'refresh',
  'detail',
  // A read whose detail was too large to record: its summary alone.
  'refresh.summary',
  'detail.summary',
] as const;
/** The report events that hold a read with its detail. */
export const WEB_CORE_RUN_DETAIL_TYPES = ['refresh', 'detail'] as const;

async function newestEvent(
  operationId: string,
  types: readonly string[] | null,
): Promise<WebCoreExecutionEventRecord | null> {
  const parsed = uuid.safeParse(operationId);
  if (!parsed.success) return null;
  const row = await prisma.webCoreExecutionEvent.findFirst({
    where: {
      operation: { externalId: parsed.data },
      ...(types === null ? {} : { type: { in: [...types] } }),
    },
    orderBy: { sequence: 'desc' },
    include: { delegation: { select: { externalId: true } } },
  });
  return row === null ? null : toEventRecord(row);
}

/** The run's newest report event; null when its runner reported none. */
export function latestWebCoreRunReport(
  operationId: string,
): Promise<WebCoreExecutionEventRecord | null> {
  return newestEvent(operationId, WEB_CORE_RUN_REPORT_TYPES);
}

/** The run's newest read with a detail; null when none was recorded. */
export function latestWebCoreRunDetail(
  operationId: string,
): Promise<WebCoreExecutionEventRecord | null> {
  return newestEvent(operationId, WEB_CORE_RUN_DETAIL_TYPES);
}

/** The run's newest event of any type; null when it has none. */
export function lastWebCoreExecutionEvent(
  operationId: string,
): Promise<WebCoreExecutionEventRecord | null> {
  return newestEvent(operationId, null);
}

/**
 * The most step log events one read of the records takes: one past the most
 * a `core.pipeline.execution.stepLog.read` returns, so it can tell more remain.
 */
export const WEB_CORE_STEP_LOG_EVENTS_TAKE_MAX =
  CORE_PIPELINE_STEP_LOG_READ_LIMIT_MAX + 1;

/**
 * One step's log events from `fromIndex`, in index order: the output events
 * the events ingest gave a step log index (CAN-6170), at most `limit`.
 */
export async function listWebCoreStepLogEvents(query: {
  readonly operationId: string;
  readonly jobId: string;
  readonly stepId: string;
  readonly fromIndex: number;
  readonly limit: number;
}): Promise<WebCoreExecutionEventRecord[]> {
  const parsed = uuid.safeParse(query.operationId);
  if (!parsed.success) return [];
  const rows = await prisma.webCoreExecutionEvent.findMany({
    where: {
      operation: { externalId: parsed.data },
      jobId: query.jobId,
      stepId: query.stepId,
      stepLogIndex: { gte: query.fromIndex },
    },
    orderBy: { stepLogIndex: 'asc' },
    take: Math.max(1, Math.min(query.limit, WEB_CORE_STEP_LOG_EVENTS_TAKE_MAX)),
    include: { delegation: { select: { externalId: true } } },
  });
  return rows.map(toEventRecord);
}

/** How many `job` children of one run a step log read takes, oldest first. */
const JOB_CHILDREN_MAX = 2048;

/**
 * A run's `job` children, oldest first, each with whether its log holds the
 * step under `jobId` (CAN-7046). A read-only job's variant that ran in a
 * sandbox of its own (CAN-6892) keeps its steps' output there, under the
 * variant's job id in its parent's workflow; a variant sent again after a
 * withdrawal runs in a newer child.
 */
export async function listWebCoreJobChildren(query: {
  readonly parentOperationId: string;
  readonly jobId: string;
  readonly stepId: string;
}): Promise<
  { readonly view: WebCoreOperationView; readonly holdsStep: boolean }[]
> {
  const parsed = uuid.safeParse(query.parentOperationId);
  if (!parsed.success) return [];
  const rows = await prisma.webCoreOperation.findMany({
    where: {
      kind: WEB_CORE_PIPELINE_RUN_KIND,
      parent: { externalId: parsed.data },
      startParams: { path: ['child', 'kind'], equals: 'job' },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: {
      parent: { select: { externalId: true } },
      _count: {
        select: {
          events: {
            where: {
              jobId: query.jobId,
              stepId: query.stepId,
              stepLogIndex: { not: null },
            },
          },
        },
      },
    },
    take: JOB_CHILDREN_MAX,
  });
  return rows.map((row) => ({
    view: toOperationView(row),
    holdsStep: row._count.events > 0,
  }));
}

/** The job ids a run's log holds the step under, at most `limit`. */
export async function listWebCoreStepLogJobIds(query: {
  readonly operationId: string;
  readonly stepId: string;
  readonly limit: number;
}): Promise<string[]> {
  const parsed = uuid.safeParse(query.operationId);
  if (!parsed.success) return [];
  const rows = await prisma.webCoreExecutionEvent.findMany({
    where: {
      operation: { externalId: parsed.data },
      stepId: query.stepId,
      stepLogIndex: { not: null },
    },
    distinct: ['jobId'],
    select: { jobId: true },
    take: Math.max(1, query.limit),
  });
  return rows.flatMap(({ jobId }) => (jobId === null ? [] : [jobId]));
}

/** An artifact a run stored, with the object that holds its bytes. */
export interface WebCoreExecutionArtifactRecord extends WebCoreObjectReference {
  readonly artifactId: string;
  readonly kind: string;
  readonly jobId: string | null;
  readonly stepId: string | null;
  readonly name: string | null;
  readonly contentType: string;
  readonly createdAt: string;
}

function toArtifactRecord(
  row: WebCoreExecutionArtifact,
): WebCoreExecutionArtifactRecord {
  return {
    artifactId: row.externalId,
    kind: row.kind,
    jobId: row.jobId,
    stepId: row.stepId,
    name: row.name,
    contentType: row.contentType,
    objectKey: row.objectKey,
    byteSize: row.byteSize,
    sha256: row.sha256,
    createdAt: iso(row.createdAt),
  };
}

/** The run's stored reports, one per kind, job and step. */
export async function listWebCoreRunReports(
  operationId: string,
): Promise<WorkerPipelineArtifact[]> {
  const parsed = uuid.safeParse(operationId);
  if (!parsed.success) return [];
  const rows = await prisma.webCoreExecutionArtifact.findMany({
    where: {
      operation: { externalId: parsed.data },
      kind: { in: ['report', 'report_json'] },
    },
    distinct: ['kind', 'jobId', 'stepId'],
    select: { kind: true, jobId: true, stepId: true },
    take: 1024,
  });
  return rows.flatMap((row) => {
    const artifact = WorkerPipelineArtifactSchema.safeParse(row);
    return artifact.success ? [artifact.data] : [];
  });
}

/** One of a run's artifacts by id; null when the run holds no such one. */
export async function getWebCoreExecutionArtifact(
  operationId: string,
  artifactId: string,
): Promise<WebCoreExecutionArtifactRecord | null> {
  const run = uuid.safeParse(operationId);
  const artifact = uuid.safeParse(artifactId);
  if (!run.success || !artifact.success) return null;
  const row = await prisma.webCoreExecutionArtifact.findFirst({
    where: {
      externalId: artifact.data,
      operation: { externalId: run.data },
    },
  });
  return row === null ? null : toArtifactRecord(row);
}

/**
 * The newest artifact of a kind a run stored for a job and step (both null
 * for the run's own); null when it stored none.
 */
export async function findWebCoreExecutionArtifact(query: {
  readonly operationId: string;
  readonly kind: string;
  readonly jobId: string | null;
  readonly stepId: string | null;
}): Promise<WebCoreExecutionArtifactRecord | null> {
  const parsed = uuid.safeParse(query.operationId);
  if (!parsed.success) return null;
  const row = await prisma.webCoreExecutionArtifact.findFirst({
    where: {
      operation: { externalId: parsed.data },
      kind: query.kind,
      jobId: query.jobId,
      stepId: query.stepId,
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  return row === null ? null : toArtifactRecord(row);
}

const ObjectReferenceSchema = z.object({
  objectKey: z.string().min(1).max(1024),
  byteSize: z.bigint().min(BigInt(0)),
  sha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});

/**
 * The run's retention, read under a share lock on its row. Ending the run
 * updates that row, so the update either waits for this insert, and stamps
 * it, or commits first and this reads its `retainUntil`.
 */
async function readRunRetention(
  tx: Prisma.TransactionClient,
  operationId: number,
): Promise<{
  retainUntil: Date | null;
  completedAt: Date | null;
  lastEventSequence: bigint;
}> {
  await tx.$queryRaw(Prisma.sql`
    SELECT "id" FROM "web_core_operations" WHERE "id" = ${operationId} FOR SHARE
  `);
  return tx.webCoreOperation.findUniqueOrThrow({
    where: { id: operationId },
    select: { retainUntil: true, completedAt: true, lastEventSequence: true },
  });
}

export interface WebCoreObjectReference {
  readonly objectKey: string;
  readonly byteSize: bigint;
  readonly sha256: string;
}

/** Records a saved output stored in object storage, under the run's retention. */
export async function recordWebCoreExecutionArtifact(
  fence: WebCoreLeaseFence,
  artifact: WebCoreObjectReference & {
    readonly kind: string;
    readonly jobId?: string | null;
    readonly stepId?: string | null;
    readonly name?: string | null;
    readonly contentType: string;
  },
  now: Date = new Date(),
): Promise<{ readonly artifactId: string }> {
  const reference = ObjectReferenceSchema.parse(artifact);
  return withLeaseFence(fence, async (tx, held) => {
    const operation = await readRunRetention(tx, held.parentOperationId);
    const row = await tx.webCoreExecutionArtifact.create({
      data: {
        operationId: held.parentOperationId,
        delegationId: held.delegationId,
        leaseEpoch: held.lease.leaseEpoch,
        kind: z.string().min(1).max(32).parse(artifact.kind),
        jobId: artifact.jobId ?? null,
        stepId: artifact.stepId ?? null,
        name: artifact.name ?? null,
        objectKey: reference.objectKey,
        contentType: z.string().min(1).max(256).parse(artifact.contentType),
        byteSize: reference.byteSize,
        sha256: reference.sha256,
        retainUntil: operation.retainUntil,
        createdAt: now,
        updatedAt: now,
      },
      select: { externalId: true },
    });
    return { artifactId: row.externalId };
  });
}

/**
 * Records a checkpoint stored in object storage. Its event sequence must not
 * pass the run's log.
 */
export async function recordWebCoreExecutionCheckpoint(
  fence: WebCoreLeaseFence,
  checkpoint: WebCoreObjectReference & {
    readonly eventSequence: bigint;
    readonly reason: string;
  },
  now: Date = new Date(),
): Promise<{ readonly checkpointId: string }> {
  const reference = ObjectReferenceSchema.parse(checkpoint);
  return withLeaseFence(fence, async (tx, held) => {
    const operation = await readRunRetention(tx, held.parentOperationId);
    if (
      checkpoint.eventSequence < BigInt(0) ||
      checkpoint.eventSequence > operation.lastEventSequence
    )
      throw new WebCoreRunRecordError(
        'invalid',
        "The checkpoint passes the run's event log.",
      );
    const row = await tx.webCoreExecutionCheckpoint.create({
      data: {
        operationId: held.parentOperationId,
        delegationId: held.delegationId,
        leaseEpoch: held.lease.leaseEpoch,
        eventSequence: checkpoint.eventSequence,
        reason: z.string().min(1).max(32).parse(checkpoint.reason),
        objectKey: reference.objectKey,
        byteSize: reference.byteSize,
        sha256: reference.sha256,
        // A checkpoint of a run that already ended is due at once (CAN-6870).
        retainUntil: operation.completedAt,
        createdAt: now,
        updatedAt: now,
      },
      select: { externalId: true },
    });
    return { checkpointId: row.externalId };
  });
}

/** A run's newest stored checkpoint (CAN-6619): what a new incarnation restores. */
export interface WebCoreExecutionCheckpointRecord extends WebCoreObjectReference {
  readonly checkpointId: string;
  readonly leaseEpoch: number;
  readonly eventSequence: bigint;
  readonly reason: string;
}

export async function latestWebCoreExecutionCheckpoint(
  operationId: string,
): Promise<WebCoreExecutionCheckpointRecord | null> {
  const parsed = uuid.safeParse(operationId);
  if (!parsed.success) return null;
  const row = await prisma.webCoreExecutionCheckpoint.findFirst({
    where: { operation: { externalId: parsed.data } },
    orderBy: [{ eventSequence: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
  });
  return row === null
    ? null
    : {
        checkpointId: row.externalId,
        leaseEpoch: row.leaseEpoch,
        eventSequence: row.eventSequence,
        reason: row.reason,
        objectKey: row.objectKey,
        byteSize: row.byteSize,
        sha256: row.sha256,
      };
}

/** The last event sequence a run's log holds; 0 for none. */
export async function webCoreRunLastEventSequence(
  operationId: string,
): Promise<bigint> {
  const parsed = uuid.safeParse(operationId);
  if (!parsed.success) return BigInt(0);
  const row = await prisma.webCoreOperation.findUnique({
    where: { externalId: parsed.data },
    select: { lastEventSequence: true },
  });
  return row?.lastEventSequence ?? BigInt(0);
}

// ---------------------------------------------------------------------------
// A cloud pipeline's data between runs (CAN-6317, plan CP-35): one archive
// per run owner and pipeline, which a run's incarnation saves through its
// lease fence. It belongs to no run, so no run's retention removes it.

/** Whose pipeline data: the run owner and the pinned pipeline. */
export interface WebCorePipelineDataKey {
  readonly ownerKind: string;
  readonly ownerId: string;
  readonly definitionSource: string;
  readonly definitionId: string;
}

export interface WebCorePipelineDataRecord extends WebCoreObjectReference {
  readonly generation: number;
  readonly operationId: string;
  readonly reason: string;
  readonly updatedAt: string;
}

const PipelineDataKeySchema = z.strictObject({
  ownerKind: z.string().min(1).max(16),
  ownerId: z.string().min(1).max(512),
  definitionSource: z.string().min(1).max(16),
  definitionId: z.string().min(1).max(512),
});

/** What a run's start names as its pipeline, as the run service records it. */
const StartPipelineSchema = z.object({
  definitionId: z.string().min(1).max(512),
  source: z.string().min(1).max(16),
  location: z.object({ projectId: z.string().min(1).max(64) }).optional(),
});

/**
 * The pipeline a data archive is kept for, from a run's recorded start: the
 * definition, or for a project workflow (CAN-6672) its project and a hash
 * of its definition, so two projects with a workflow of the same name keep
 * their own and the key fits whatever path the id names. Null for a start
 * that names no pipeline whose data is kept.
 */
export function webCorePipelineDataDefinitionIdOf(
  startParams: unknown,
): { readonly source: string; readonly definitionId: string } | null {
  const start = StartPipelineSchema.safeParse(startParams);
  if (!start.success) return null;
  // A schedule's workflow snapshot keeps its desktop pipeline's data across
  // revisions (CAN-6914): its key without the revision's hash. Its delegated
  // children (`child:<pipeline>`) keep theirs by their id, as a shared
  // root's do.
  if (start.data.source === 'user')
    return {
      source: 'user',
      definitionId:
        workflowSnapshotPipelineDataId(start.data.definitionId) ??
        start.data.definitionId,
    };
  if (start.data.source !== 'project')
    return { source: start.data.source, definitionId: start.data.definitionId };
  if (start.data.location === undefined) return null;
  const hash = createHash('sha256')
    .update(start.data.definitionId)
    .digest('hex');
  return {
    source: 'project',
    definitionId: `${start.data.location.projectId.toLowerCase()}/${hash}`,
  };
}

/** Whether a run keeps the pipeline data `key` names: its owner's, its pipeline's. */
export function webCoreRunKeepsPipelineData(
  run: {
    readonly ownerKind: string;
    readonly ownerId: string;
    readonly startParams: unknown;
  },
  key: WebCorePipelineDataKey,
): boolean {
  const pipeline = webCorePipelineDataDefinitionIdOf(run.startParams);
  return (
    run.ownerKind === key.ownerKind &&
    run.ownerId === key.ownerId &&
    pipeline !== null &&
    pipeline.source === key.definitionSource &&
    pipeline.definitionId === key.definitionId
  );
}

function pipelineDataWhere(
  key: WebCorePipelineDataKey,
): Prisma.WebCorePipelineDataWhereUniqueInput {
  return { ownerKind_ownerId_definitionSource_definitionId: key };
}

/** The advisory lock key that serializes one pipeline's saves. */
function pipelineDataLockKey(key: WebCorePipelineDataKey): string {
  return JSON.stringify([
    'web_core_pipeline_data',
    key.ownerKind,
    key.ownerId,
    key.definitionSource,
    key.definitionId,
  ]);
}

/** The pipeline's saved data, or null when no run saved any yet. */
export async function getWebCorePipelineData(
  key: WebCorePipelineDataKey,
): Promise<WebCorePipelineDataRecord | null> {
  const row = await prisma.webCorePipelineData.findUnique({
    where: pipelineDataWhere(PipelineDataKeySchema.parse(key)),
  });
  return row === null
    ? null
    : {
        objectKey: row.objectKey,
        byteSize: row.byteSize,
        sha256: row.sha256,
        generation: row.generation,
        operationId: row.operationId,
        reason: row.reason,
        updatedAt: iso(row.updatedAt),
      };
}

/**
 * Records the pipeline's data saved from a run, in place of what was saved
 * before, through the run's lease fence. Refused unless the run is this
 * owner's run of this pipeline. Answers the object it replaced, which the
 * caller deletes once this commits.
 */
export async function recordWebCorePipelineData(
  fence: WebCoreLeaseFence,
  key: WebCorePipelineDataKey,
  saved: WebCoreObjectReference & { readonly reason: string },
  now: Date = new Date(),
): Promise<{ readonly generation: number; readonly replaced: string | null }> {
  const where = PipelineDataKeySchema.parse(key);
  const reference = ObjectReferenceSchema.parse(saved);
  const reason = z.string().min(1).max(32).parse(saved.reason);
  return withLeaseFence(fence, async (tx, held) => {
    const operation = await tx.webCoreOperation.findUniqueOrThrow({
      where: { id: held.parentOperationId },
      select: {
        externalId: true,
        ownerKind: true,
        ownerId: true,
        startParams: true,
      },
    });
    if (!webCoreRunKeepsPipelineData(operation, where))
      throw new WebCoreRunRecordError(
        'conflict',
        "The run does not keep this pipeline's data.",
      );
    // Saves of one pipeline from different runs hold different delegation
    // locks, so they take this one too: each reads the object the last save
    // named and replaces it in turn, and no saved object is left unnamed.
    await tx.$queryRaw(Prisma.sql`
      SELECT pg_advisory_xact_lock(hashtextextended(${pipelineDataLockKey(where)}, 0))::text
    `);
    const previous = await tx.webCorePipelineData.findUnique({
      where: pipelineDataWhere(where),
      select: { objectKey: true, generation: true },
    });
    const row = await tx.webCorePipelineData.upsert({
      where: pipelineDataWhere(where),
      create: {
        ...where,
        objectKey: reference.objectKey,
        byteSize: reference.byteSize,
        sha256: reference.sha256,
        operationId: operation.externalId,
        leaseEpoch: held.lease.leaseEpoch,
        reason,
        createdAt: now,
        updatedAt: now,
      },
      update: {
        objectKey: reference.objectKey,
        byteSize: reference.byteSize,
        sha256: reference.sha256,
        generation: { increment: 1 },
        operationId: operation.externalId,
        leaseEpoch: held.lease.leaseEpoch,
        reason,
        updatedAt: now,
      },
      select: { generation: true },
    });
    return {
      generation: row.generation,
      replaced:
        previous !== null && previous.objectKey !== reference.objectKey
          ? previous.objectKey
          : null,
    };
  });
}

// ---------------------------------------------------------------------------
// The admission queue. CP-18 decides who is admitted; this keeps the order.

/**
 * Every dispatch of a run and its children, oldest first, each with every
 * lease epoch and the Core sandbox and process it ran in (CAN-6377).
 */
export async function listWebCoreRunDelegations(operationId: string): Promise<
  Array<{
    readonly delegation: DelegationRecord;
    readonly leases: WebCoreDelegationLeaseView[];
  }>
> {
  const parsed = uuid.safeParse(operationId);
  if (!parsed.success) return [];
  const rows = await prisma.webCoreDelegation.findMany({
    where: { rootExternalId: parsed.data },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: 100,
    ...delegationQuery(),
  });
  const leases = await prisma.webCoreDelegationLease.findMany({
    where: { delegationId: { in: rows.map((row) => row.id) } },
    orderBy: [{ delegationId: 'asc' }, { leaseEpoch: 'asc' }],
    include: LEASE_INCLUDE,
  });
  return rows.map((row) => ({
    delegation: toDelegationRecord(row),
    leases: leases
      .filter((lease) => lease.delegationId === row.id)
      .map(toLeaseView),
  }));
}

export interface WebCoreAdmissionEntry {
  readonly operationId: string;
  readonly queueKey: string;
  readonly state: 'waiting' | 'admitted' | 'released';
  readonly enqueuedAt: string;
  readonly admittedAt: string | null;
  readonly releasedAt: string | null;
}

function toAdmissionEntry(
  row: WebCoreAdmissionQueueEntry & { operation: { externalId: string } },
): WebCoreAdmissionEntry {
  return {
    operationId: row.operation.externalId,
    queueKey: row.queueKey,
    state:
      row.state === 'WAITING'
        ? 'waiting'
        : row.state === 'ADMITTED'
          ? 'admitted'
          : 'released',
    enqueuedAt: iso(row.enqueuedAt),
    admittedAt: isoOrNull(row.admittedAt),
    releasedAt: isoOrNull(row.releasedAt),
  };
}

/** Queues an operation once; queueing it again returns its entry. */
export async function enqueueWebCoreAdmission(
  operationId: string,
  queueKey: string,
  now: Date = new Date(),
): Promise<WebCoreAdmissionEntry> {
  const operation = await prisma.webCoreOperation.findUnique({
    where: { externalId: uuid.parse(operationId) },
    select: { id: true },
  });
  if (operation === null)
    throw new WebCoreRunRecordError('not_found', 'No such operation.');
  const row = await prisma.webCoreAdmissionQueueEntry.upsert({
    where: { operationId: operation.id },
    create: {
      operationId: operation.id,
      queueKey: z.string().min(1).max(256).parse(queueKey),
      enqueuedAt: now,
      createdAt: now,
      updatedAt: now,
    },
    update: {},
    include: { operation: { select: { externalId: true } } },
  });
  return toAdmissionEntry(row);
}

/** The waiting entries of one pool, oldest first. */
export async function listWebCoreAdmissionQueue(
  queueKey: string,
  limit: number,
): Promise<WebCoreAdmissionEntry[]> {
  const rows = await prisma.webCoreAdmissionQueueEntry.findMany({
    where: { queueKey, state: 'WAITING' },
    orderBy: [{ enqueuedAt: 'asc' }, { id: 'asc' }],
    take: Math.max(1, Math.min(limit, 500)),
    include: { operation: { select: { externalId: true } } },
  });
  return rows.map(toAdmissionEntry);
}

/** How many runs of one pool hold a slot and how many wait (CAN-6377). */
export async function countWebCoreAdmissions(
  queueKey: string,
): Promise<{ readonly admitted: number; readonly waiting: number }> {
  const groups = await prisma.webCoreAdmissionQueueEntry.groupBy({
    by: ['state'],
    where: { queueKey, state: { in: ['ADMITTED', 'WAITING'] } },
    _count: { _all: true },
  });
  const count = (state: 'ADMITTED' | 'WAITING'): number =>
    groups.find((group) => group.state === state)?._count._all ?? 0;
  return { admitted: count('ADMITTED'), waiting: count('WAITING') };
}

/** An operation's entry, or null when it was never queued. */
export async function getWebCoreAdmission(
  operationId: string,
): Promise<WebCoreAdmissionEntry | null> {
  const parsed = uuid.safeParse(operationId);
  if (!parsed.success) return null;
  const row = await prisma.webCoreAdmissionQueueEntry.findFirst({
    where: { operation: { externalId: parsed.data } },
    include: { operation: { select: { externalId: true } } },
  });
  return row === null ? null : toAdmissionEntry(row);
}

/**
 * Admits the oldest waiting entries of one pool while fewer than `cap` hold
 * a slot, and returns the operations it admitted. Admissions of one pool are
 * serialized by a transaction lock on its key, so two callers never admit
 * past the cap between them.
 */
/**
 * The cap an admission reads under its pool's lock, on the admission's own
 * transaction so it needs no second connection while it holds the lock.
 */
type WebCoreAdmissionCap = (tx: Prisma.TransactionClient) => Promise<number>;

export async function admitWebCoreAdmissionsWithin(
  queueKey: string,
  cap: number | WebCoreAdmissionCap,
  now: Date = new Date(),
): Promise<string[]> {
  const key = z.string().min(1).max(256).parse(queueKey);
  return prisma.$transaction(async (tx) => {
    await lockWebCoreAdmissionPool(tx, key);
    // Read under the lock, which a cap change takes too (CAN-6377).
    const limit = z
      .number()
      .int()
      .min(0)
      .max(500)
      .parse(typeof cap === 'number' ? cap : await cap(tx));
    const held = await tx.webCoreAdmissionQueueEntry.count({
      where: { queueKey: key, state: 'ADMITTED' },
    });
    if (held >= limit) return [];
    const waiting = await tx.webCoreAdmissionQueueEntry.findMany({
      where: { queueKey: key, state: 'WAITING' },
      orderBy: [{ enqueuedAt: 'asc' }, { id: 'asc' }],
      take: limit - held,
      include: { operation: { select: { externalId: true } } },
    });
    if (waiting.length === 0) return [];
    // Only the rows this update moved: a release that took an entry since
    // it was read does not take this pool's lock.
    const moved = await tx.webCoreAdmissionQueueEntry.updateManyAndReturn({
      where: { id: { in: waiting.map((entry) => entry.id) }, state: 'WAITING' },
      data: { state: 'ADMITTED', admittedAt: now, updatedAt: now },
      select: { id: true },
    });
    const admitted = new Set(moved.map((entry) => entry.id));
    return waiting
      .filter((entry) => admitted.has(entry.id))
      .map((entry) => entry.operation.externalId);
  });
}

/**
 * Takes one admission pool's lock for the rest of the transaction: admission
 * holds it while it counts and admits, and a change to the pool's cap holds
 * it while it writes, so the two never interleave.
 */
export async function lockWebCoreAdmissionPool(
  tx: Prisma.TransactionClient,
  queueKey: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`web-core-admission:${queueKey}`}, 0))`;
}

/** Admits a waiting entry; false when it was not waiting. */
export async function admitWebCoreOperation(
  operationId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const { count } = await prisma.webCoreAdmissionQueueEntry.updateMany({
    where: {
      operation: { externalId: uuid.parse(operationId) },
      state: 'WAITING',
    },
    data: { state: 'ADMITTED', admittedAt: now, updatedAt: now },
  });
  return count === 1;
}

/** Frees an entry's slot or withdraws it; false when it was already released. */
export async function releaseWebCoreAdmission(
  operationId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const { count } = await prisma.webCoreAdmissionQueueEntry.updateMany({
    where: {
      operation: { externalId: uuid.parse(operationId) },
      state: { not: 'RELEASED' },
    },
    data: { state: 'RELEASED', releasedAt: now, updatedAt: now },
  });
  return count === 1;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}
