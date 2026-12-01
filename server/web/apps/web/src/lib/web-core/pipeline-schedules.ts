// ---------------------------------------------------------------------------
// Cloud workflow schedules (CAN-6183, plan CP-71, decisions P3 and P7):
// `core.pipeline.schedule.*` on the web core.
//
// A workflow schedule that runs in the cloud is stored here; the desktop
// keeps a stub that names it and never fires it. The server record is
// authoritative, so a desktop moving a schedule back deletes it here first
// and rebuilds its local record from the deleted row this answers.
//
// Each schedule belongs to the person who created it and runs for an owner
// they may act for now (`personal` or a current organization). Its workflow
// is pinned (P7): a shared, curated or project definition by its
// `core.pipeline.definition.get` id, or a snapshot of a workflow that exists
// on one desktop only, content-addressed per person.
//
// Every operation serves behind the `canopy-cloud-pipelines` rollout flag
// (CAN-6085). The scheduler (`cloud-schedules.ts`, CP-46) fires them; a
// workflow that reaches the Orchestrator is refused here, since it never
// runs in the cloud.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  PIPELINE_SCHEDULE_FIRED_THROUGH_REVISION,
  PIPELINE_SCHEDULE_INSTRUCTION_DEFINITIONS,
  PIPELINE_SCHEDULE_LIST_DEFAULT_LIMIT,
  PIPELINE_SCHEDULE_MAX_PER_USER,
  PIPELINE_SCHEDULE_QUERY_DEFINITIONS,
  PipelineScheduleDestinationSchema,
  PipelineScheduleResultSchema,
  type CorePipelineScheduleOperation,
  type PipelineSchedule,
  type PipelineScheduleCreateParams,
  type PipelineScheduleDeleteParams,
  type PipelineScheduleDestination,
  type PipelineScheduleGetParams,
  type PipelineScheduleListParams,
  type PipelineScheduleListResult,
  type PipelineScheduleResult,
  type PipelineScheduleTrigger,
  type PipelineScheduleUpdateParams,
  type PipelineScheduleWorkflow,
  type PipelineScheduleWorkflowInput,
} from '@canopy/protocol/canopy-core';
import { parseSharedPipelineLocalId } from '@canopy/protocol/pipelines';
import { parsePipelineText } from '@canopy/pipeline-interop';
import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { isUniqueConstraintError } from '@/lib/prisma-serializable';
import { cloudPipelineRunsEnabled } from '@/lib/web-core/cloud-pipeline-flag';
import {
  PRISMA_CLOUD_RUN_DEFINITION_SOURCES,
  createCloudRunDefinitionGet,
  type CloudRunDefinitionGet,
} from '@/lib/web-core/cloud-run-definitions';
import {
  decideRunOwnerMembership,
  runOwnerContext,
} from '@/lib/web-core/cloud-run-owner-policy';
import { cloudRunAccountOf } from '@/lib/web-core/cloud-run-service';
import { cloudScheduleWorkflowFactsOf } from '@/lib/web-core/cloud-schedules';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { withTransactionalIdempotency } from '@/lib/web-core/idempotency';
import {
  WebCoreError,
  defineWebCoreOperation,
  refuse,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';
import { workflowSnapshotDefinitionId } from '@/lib/web-core/cloud-run-workflow-snapshot-ids';

const QUERIES = PIPELINE_SCHEDULE_QUERY_DEFINITIONS;
const INSTRUCTIONS = PIPELINE_SCHEDULE_INSTRUCTION_DEFINITIONS;

/** A stored schedule, as the store reads it. */
export interface PipelineScheduleRow {
  readonly scheduleId: string;
  readonly userId: number;
  readonly revision: number;
  readonly runOwner: string;
  readonly name: string;
  readonly sourcePipelineId: string;
  readonly sourceRecordId: string;
  readonly workflow: PipelineScheduleWorkflow;
  readonly trigger: PipelineScheduleTrigger;
  readonly runCondition: string | null;
  readonly enabled: boolean;
  readonly inputs: Readonly<Record<string, string>>;
  readonly destination: PipelineScheduleDestination;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  /** The single-fire guard (CAN-6917): the latest slot fired anywhere. */
  readonly firedThrough: Date | null;
}

/** What a create writes. */
export interface PipelineScheduleCreate {
  readonly userId: number;
  readonly runOwner: string;
  readonly name: string;
  readonly sourcePipelineId: string;
  readonly sourceRecordId: string;
  readonly workflow: PipelineScheduleWorkflowInput;
  readonly trigger: PipelineScheduleTrigger;
  readonly runCondition: string | null;
  readonly enabled: boolean;
  readonly inputs: Readonly<Record<string, string>>;
  readonly destination: PipelineScheduleDestination;
  /** The last slot the desktop fired before the move (CAN-6917). */
  readonly firedThrough: Date | null;
}

/** What an update changes; absent fields keep their values. */
export interface PipelineScheduleChange {
  readonly runOwner?: string;
  readonly name?: string;
  readonly workflow?: PipelineScheduleWorkflowInput;
  readonly trigger?: PipelineScheduleTrigger;
  readonly runCondition?: string | null;
  readonly enabled?: boolean;
  readonly inputs?: Readonly<Record<string, string>>;
  readonly destination?: PipelineScheduleDestination;
}

/** A page position: the last row's creation time and id. */
export interface PipelineScheduleCursor {
  readonly createdAt: Date;
  readonly scheduleId: string;
}

export interface PipelineScheduleFilter {
  readonly sourcePipelineId?: string;
  readonly sourceRecordId?: string;
  readonly runOwner?: string;
}

/**
 * The records the service reads and writes; Prisma in production. Writes run
 * in `Tx`, the transaction their idempotency receipt commits in, so a
 * committed write always replays.
 */
export interface PipelineScheduleStore<Tx> {
  count(tx: Tx, userId: number): Promise<number>;
  /** The new row, or the id of the schedule that already holds the record. */
  create(
    tx: Tx,
    input: PipelineScheduleCreate,
  ): Promise<PipelineScheduleRow | { readonly taken: string }>;
  /** The schedule that holds a desktop record, outside any write. */
  findBySourceRecord(
    userId: number,
    sourceRecordId: string,
  ): Promise<string | null>;
  get(userId: number, scheduleId: string): Promise<PipelineScheduleRow | null>;
  /** The caller's rows after `after`, oldest first, at most `limit`. */
  list(
    userId: number,
    filter: PipelineScheduleFilter,
    after: PipelineScheduleCursor | null,
    limit: number,
  ): Promise<PipelineScheduleRow[]>;
  /** The changed row, `conflict` at another revision, or null when absent. */
  update(
    tx: Tx,
    userId: number,
    scheduleId: string,
    expectedRevision: number,
    change: PipelineScheduleChange,
  ): Promise<PipelineScheduleRow | 'conflict' | null>;
  /** The row as it was deleted, `conflict`, or null when absent. */
  delete(
    tx: Tx,
    userId: number,
    scheduleId: string,
    expectedRevision: number | undefined,
  ): Promise<PipelineScheduleRow | 'conflict' | null>;
}

/**
 * Runs a keyed write once per idempotency key, its effect and receipt in one
 * transaction; `withTransactionalIdempotency` in production.
 */
export type PipelineScheduleIdempotency<Tx> = (
  session: WebCoreSession,
  operation: { readonly name: CorePipelineScheduleOperation },
  key: string,
  params: unknown,
  run: (tx: Tx) => Promise<PipelineScheduleResult>,
) => Promise<PipelineScheduleResult>;

export interface PipelineScheduleServiceDeps<Tx> {
  readonly store: PipelineScheduleStore<Tx>;
  readonly definitions: CloudRunDefinitionGet;
  readonly enabled: (session: WebCoreSession) => Promise<boolean>;
  readonly idempotent: PipelineScheduleIdempotency<Tx>;
}

export interface PipelineScheduleService {
  create(
    session: WebCoreSession,
    params: PipelineScheduleCreateParams,
  ): Promise<PipelineScheduleResult>;
  get(
    session: WebCoreSession,
    params: PipelineScheduleGetParams,
  ): Promise<PipelineScheduleResult>;
  list(
    session: WebCoreSession,
    params: PipelineScheduleListParams,
  ): Promise<PipelineScheduleListResult>;
  update(
    session: WebCoreSession,
    params: PipelineScheduleUpdateParams,
  ): Promise<PipelineScheduleResult>;
  delete(
    session: WebCoreSession,
    params: PipelineScheduleDeleteParams,
  ): Promise<PipelineScheduleResult>;
}

const UNAVAILABLE = (): WebCoreError =>
  refuse('capability_unavailable', "Cloud schedules aren't available.");

const NOT_FOUND = (): WebCoreError =>
  refuse('not_found', 'This schedule was not found.', {
    code: 'core.pipeline.schedule.notFound',
  });

const CONFLICT = (): WebCoreError =>
  refuse('conflict', 'This schedule changed. Refresh and try again.', {
    code: 'core.pipeline.schedule.revisionConflict',
  });

const CURATED_PREFIX = 'curated:';

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * A row as the protocol answers it; `firedThrough` and `runDefinitionId`
 * only for a caller that sent schema revision 2 (CAN-6917).
 */
function toSchedule(
  row: PipelineScheduleRow,
  view?: {
    readonly revision: number | undefined;
    readonly session: WebCoreSession;
  },
): PipelineSchedule {
  return {
    scheduleId: row.scheduleId,
    revision: row.revision,
    owner: row.runOwner,
    name: row.name,
    sourcePipelineId: row.sourcePipelineId,
    sourceRecordId: row.sourceRecordId,
    workflow: row.workflow,
    trigger: row.trigger,
    runCondition: row.runCondition,
    enabled: row.enabled,
    inputs: { ...row.inputs },
    destination: row.destination,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(view?.revision === PIPELINE_SCHEDULE_FIRED_THROUGH_REVISION
      ? {
          firedThrough: row.firedThrough?.toISOString() ?? null,
          // What the scheduler starts each run with (`cloud-schedules.ts`).
          runDefinitionId:
            row.workflow.kind === 'definition'
              ? row.workflow.definitionId
              : workflowSnapshotDefinitionId({
                  userExternalId: view.session.user.externalId,
                  sourcePipelineId: row.sourcePipelineId,
                  contentHash: row.workflow.contentHash,
                }),
        }
      : {}),
  };
}

const CursorSchema = z.strictObject({
  createdAt: z.iso.datetime(),
  scheduleId: z.uuid(),
});

function encodeCursor(row: PipelineScheduleRow): string {
  return Buffer.from(
    JSON.stringify({
      createdAt: row.createdAt.toISOString(),
      scheduleId: row.scheduleId,
    }),
    'utf8',
  ).toString('base64url');
}

function decodeCursor(cursor: string): PipelineScheduleCursor {
  try {
    const parsed = CursorSchema.parse(
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
    );
    return {
      createdAt: new Date(parsed.createdAt),
      scheduleId: parsed.scheduleId,
    };
  } catch {
    throw refuse('invalid_argument', 'The cursor is not valid.', {
      details: { field: 'cursor' },
    });
  }
}

/**
 * A definition refusal, as a schedule write reports it; transient stays
 * retryable. The refusal's cause (a failed source read) carries over.
 */
function workflowRefusal(error: unknown): WebCoreError {
  if (error instanceof WebCoreError && error.payload.kind === 'unavailable')
    return refuse('unavailable', error.payload.message, {
      retry: { kind: 'same_idempotency_key', delayMs: 1_000 },
      cause: error.cause,
    });
  if (error instanceof WebCoreError)
    return refuse(
      'failed_precondition',
      "This workflow can't run in the cloud for this owner.",
      {
        code: 'core.pipeline.schedule.workflowUnavailable',
        details: {
          reason: error.payload.code ?? error.payload.kind,
        },
        cause: error.cause,
      },
    );
  throw error;
}

/**
 * Refuses a workflow that reaches the Orchestrator, such as a converted
 * Orchestrator automation's (`create-bot-entry`): it only runs on desktop,
 * so it never fires in the cloud (CAN-6914).
 */
function refuseOrchestrator(document: string): void {
  if (cloudScheduleWorkflowFactsOf(document)?.orchestrator === true)
    throw refuse(
      'failed_precondition',
      'This workflow uses the Orchestrator, which only runs in the desktop app.',
      {
        code: 'core.pipeline.schedule.workflowUnavailable',
        details: { reason: 'orchestrator' },
      },
    );
}

export function createPipelineScheduleService<Tx>(
  deps: PipelineScheduleServiceDeps<Tx>,
): PipelineScheduleService {
  const { store } = deps;

  async function gate(session: WebCoreSession): Promise<void> {
    if (!(await deps.enabled(session))) throw UNAVAILABLE();
  }

  /** Refuses an owner the caller may not act for now. */
  function checkOwner(session: WebCoreSession, owner: string): void {
    const context = runOwnerContext(owner);
    if (
      context === null ||
      !decideRunOwnerMembership(context, cloudRunAccountOf(session)).allow
    )
      throw refuse(
        'permission_denied',
        "You can't schedule runs for this owner.",
        { code: 'core.pipeline.schedule.ownerDenied' },
      );
  }

  /** Refuses a workflow that can't be pinned for `owner`. */
  async function checkWorkflow(
    session: WebCoreSession,
    owner: string,
    workflow: PipelineScheduleWorkflowInput,
  ): Promise<void> {
    if (workflow.kind === 'snapshot') {
      if (sha256(workflow.document) !== workflow.contentHash)
        throw refuse(
          'invalid_argument',
          "The workflow doesn't match its content hash.",
          {
            code: 'core.pipeline.schedule.digestMismatch',
            details: { field: 'workflow.contentHash' },
          },
        );
      try {
        parsePipelineText(workflow.document);
      } catch {
        throw refuse('invalid_argument', "The workflow couldn't be read.", {
          details: { field: 'workflow.document' },
        });
      }
      refuseOrchestrator(workflow.document);
      return;
    }
    const named =
      workflow.source === 'shared'
        ? parseSharedPipelineLocalId(workflow.definitionId) !== null
        : workflow.source === 'curated'
          ? workflow.definitionId.startsWith(CURATED_PREFIX)
          : parseSharedPipelineLocalId(workflow.definitionId) === null &&
            !workflow.definitionId.startsWith(CURATED_PREFIX);
    if (!named)
      throw refuse(
        'invalid_argument',
        `The definition id is not a ${workflow.source} definition.`,
        { details: { field: 'workflow.definitionId' } },
      );
    // A project definition lives in a checkout; it is read when the
    // schedule fires (CP-29), as any project run reads it.
    if (workflow.source === 'project') return;
    let document: string;
    try {
      const read = await deps.definitions(
        { definitionId: workflow.definitionId, owner },
        { account: cloudRunAccountOf(session), brandId: session.brandId },
      );
      document = read.definition.document;
    } catch (error) {
      throw workflowRefusal(error);
    }
    refuseOrchestrator(document);
  }

  async function own(
    session: WebCoreSession,
    scheduleId: string,
  ): Promise<PipelineScheduleRow> {
    const row = await store.get(session.user.id, scheduleId);
    if (row === null) throw NOT_FOUND();
    return row;
  }

  return {
    async create(session, params) {
      await gate(session);
      checkOwner(session, params.owner);
      await checkWorkflow(session, params.owner, params.workflow);
      const taken = (scheduleId: string): WebCoreError =>
        refuse('already_exists', 'This schedule is already in the cloud.', {
          code: 'core.pipeline.schedule.sourceRecordTaken',
          details: { scheduleId },
        });
      try {
        return await deps.idempotent(
          session,
          { name: 'core.pipeline.schedule.create' },
          params._meta.idempotencyKey,
          params,
          async (tx) => {
            if (
              (await store.count(tx, session.user.id)) >=
              PIPELINE_SCHEDULE_MAX_PER_USER
            )
              throw refuse(
                'resource_exhausted',
                `You can keep up to ${PIPELINE_SCHEDULE_MAX_PER_USER} cloud schedules.`,
                { code: 'core.pipeline.schedule.limitReached' },
              );
            const created = await store.create(tx, {
              userId: session.user.id,
              runOwner: params.owner,
              name: params.name,
              sourcePipelineId: params.sourcePipelineId,
              sourceRecordId: params.sourceRecordId,
              workflow: params.workflow,
              trigger: params.trigger,
              runCondition: params.runCondition ?? null,
              enabled: params.enabled,
              inputs: params.inputs ?? {},
              destination: params.destination,
              firedThrough:
                params.firedThrough === undefined
                  ? null
                  : new Date(params.firedThrough),
            });
            if ('taken' in created) throw taken(created.taken);
            return {
              schedule: toSchedule(created, {
                revision: params.revision,
                session,
              }),
            };
          },
        );
      } catch (error) {
        // A concurrent create of the same record won the unique key.
        if (!isUniqueConstraintError(error)) throw error;
        const holder = await store.findBySourceRecord(
          session.user.id,
          params.sourceRecordId,
        );
        if (holder === null) throw error;
        throw taken(holder);
      }
    },

    async get(session, params) {
      await gate(session);
      return {
        schedule: toSchedule(await own(session, params.scheduleId), {
          revision: params.revision,
          session,
        }),
      };
    },

    async list(session, params) {
      await gate(session);
      const limit = params.limit ?? PIPELINE_SCHEDULE_LIST_DEFAULT_LIMIT;
      const rows = await store.list(
        session.user.id,
        {
          ...(params.sourcePipelineId === undefined
            ? {}
            : { sourcePipelineId: params.sourcePipelineId }),
          ...(params.sourceRecordId === undefined
            ? {}
            : { sourceRecordId: params.sourceRecordId }),
          ...(params.owner === undefined ? {} : { runOwner: params.owner }),
        },
        params.cursor === undefined ? null : decodeCursor(params.cursor),
        limit + 1,
      );
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        schedules: page.map((row) => toSchedule(row)),
        nextCursor:
          rows.length > limit && last !== undefined ? encodeCursor(last) : null,
      };
    },

    async update(session, params) {
      await gate(session);
      const current = await own(session, params.scheduleId);
      const owner = params.owner ?? current.runOwner;
      checkOwner(session, owner);
      // A new owner must be able to run the workflow the schedule keeps.
      const workflow =
        params.workflow ??
        (params.owner !== undefined && current.workflow.kind === 'definition'
          ? current.workflow
          : undefined);
      if (workflow !== undefined) await checkWorkflow(session, owner, workflow);
      return deps.idempotent(
        session,
        { name: 'core.pipeline.schedule.update' },
        params._meta.idempotencyKey,
        params,
        async (tx) => {
          const updated = await store.update(
            tx,
            session.user.id,
            params.scheduleId,
            params.expectedRevision,
            {
              ...(params.owner === undefined ? {} : { runOwner: params.owner }),
              ...(params.name === undefined ? {} : { name: params.name }),
              ...(params.workflow === undefined
                ? {}
                : { workflow: params.workflow }),
              ...(params.trigger === undefined
                ? {}
                : { trigger: params.trigger }),
              ...(params.runCondition === undefined
                ? {}
                : { runCondition: params.runCondition }),
              ...(params.enabled === undefined
                ? {}
                : { enabled: params.enabled }),
              ...(params.inputs === undefined ? {} : { inputs: params.inputs }),
              ...(params.destination === undefined
                ? {}
                : { destination: params.destination }),
            },
          );
          if (updated === null) throw NOT_FOUND();
          if (updated === 'conflict') throw CONFLICT();
          return { schedule: toSchedule(updated) };
        },
      );
    },

    async delete(session, params) {
      await gate(session);
      return deps.idempotent(
        session,
        { name: 'core.pipeline.schedule.delete' },
        params._meta.idempotencyKey,
        params,
        async (tx) => {
          const deleted = await store.delete(
            tx,
            session.user.id,
            params.scheduleId,
            params.expectedRevision,
          );
          if (deleted === null) throw NOT_FOUND();
          if (deleted === 'conflict') throw CONFLICT();
          return {
            schedule: toSchedule(deleted, {
              revision: params.revision,
              session,
            }),
          };
        },
      );
    },
  };
}

// ---------------------------------------------------------------------------
// The Prisma store.
// ---------------------------------------------------------------------------

/** What the schedule store reads of a row; the scheduler reads it too (CAN-6914). */
export const PIPELINE_SCHEDULE_SELECT = {
  id: true,
  externalId: true,
  userId: true,
  revision: true,
  runOwner: true,
  name: true,
  sourcePipelineId: true,
  sourceRecordId: true,
  workflowKind: true,
  definitionSource: true,
  definitionId: true,
  snapshotId: true,
  snapshot: { select: { contentHash: true, packageDigest: true } },
  cronExpression: true,
  runAt: true,
  timeZone: true,
  runCondition: true,
  enabled: true,
  inputs: true,
  destination: true,
  createdAt: true,
  updatedAt: true,
  firedThrough: true,
} as const;

export type PipelineScheduleRecord = Prisma.CloudWorkflowScheduleGetPayload<{
  select: typeof PIPELINE_SCHEDULE_SELECT;
}>;

const InputsSchema = z.record(z.string(), z.string());
const DefinitionSourceSchema = z.enum(['shared', 'curated', 'project']);

/** A stored row as the protocol reads it; a row the checks allow always maps. */
export function pipelineScheduleRowOf(
  record: PipelineScheduleRecord,
): PipelineScheduleRow {
  let workflow: PipelineScheduleWorkflow;
  if (record.workflowKind === 'SNAPSHOT') {
    if (record.snapshot === null)
      throw new Error('A snapshot schedule has no snapshot.');
    workflow = {
      kind: 'snapshot',
      contentHash: record.snapshot.contentHash,
      packageDigest: record.snapshot.packageDigest,
    };
  } else {
    if (record.definitionId === null)
      throw new Error('A definition schedule has no definition id.');
    workflow = {
      kind: 'definition',
      source: DefinitionSourceSchema.parse(record.definitionSource),
      definitionId: record.definitionId,
    };
  }
  let trigger: PipelineScheduleTrigger;
  if (record.cronExpression !== null)
    trigger = {
      kind: 'cron',
      expression: record.cronExpression,
      timeZone: record.timeZone,
    };
  else if (record.runAt !== null)
    trigger = {
      kind: 'one_time',
      runAt: record.runAt.toISOString(),
      timeZone: record.timeZone,
    };
  else throw new Error('A schedule has no trigger.');
  return {
    scheduleId: record.externalId,
    userId: record.userId,
    revision: record.revision,
    runOwner: record.runOwner,
    name: record.name,
    sourcePipelineId: record.sourcePipelineId,
    sourceRecordId: record.sourceRecordId,
    workflow,
    trigger,
    runCondition: record.runCondition,
    enabled: record.enabled,
    inputs: InputsSchema.parse(record.inputs),
    destination: PipelineScheduleDestinationSchema.parse(record.destination),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    firedThrough: record.firedThrough,
  };
}

function triggerColumns(trigger: PipelineScheduleTrigger): {
  cronExpression: string | null;
  runAt: Date | null;
  timeZone: string;
} {
  return trigger.kind === 'cron'
    ? {
        cronExpression: trigger.expression,
        runAt: null,
        timeZone: trigger.timeZone,
      }
    : {
        cronExpression: null,
        runAt: new Date(trigger.runAt),
        timeZone: trigger.timeZone,
      };
}

type Transaction = Prisma.TransactionClient;

/** The workflow columns, upserting a snapshot's row inside `tx`. */
async function workflowColumns(
  tx: Transaction,
  userId: number,
  workflow: PipelineScheduleWorkflowInput,
): Promise<{
  workflowKind: 'DEFINITION' | 'SNAPSHOT';
  definitionSource: string | null;
  definitionId: string | null;
  snapshotId: number | null;
}> {
  if (workflow.kind === 'definition')
    return {
      workflowKind: 'DEFINITION',
      definitionSource: workflow.source,
      definitionId: workflow.definitionId,
      snapshotId: null,
    };
  const pinKey = `${workflow.contentHash}:${workflow.packageDigest ?? 'none'}`;
  const snapshot = await tx.cloudWorkflowSnapshot.upsert({
    where: { userId_pinKey: { userId, pinKey } },
    create: {
      userId,
      pinKey,
      contentHash: workflow.contentHash,
      packageDigest: workflow.packageDigest,
      document: workflow.document,
    },
    update: {},
    select: { id: true },
  });
  return {
    workflowKind: 'SNAPSHOT',
    definitionSource: null,
    definitionId: null,
    snapshotId: snapshot.id,
  };
}

/** Deletes a snapshot no schedule pins any more. */
async function dropUnpinnedSnapshot(
  tx: Transaction,
  snapshotId: number | null,
): Promise<void> {
  if (snapshotId === null) return;
  await deleteUnneededWorkflowSnapshots(tx, { snapshotId });
}

/**
 * Deletes snapshots no schedule pins and no unsettled schedule firing still
 * runs (CAN-6914): a slot that fired before its schedule changed workflow
 * runs the document it pinned. One snapshot by id, or up to `limit` of the
 * ones left once their firings settled; answers how many it deleted.
 */
export async function deleteUnneededWorkflowSnapshots(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  scope: { readonly snapshotId: number } | { readonly limit: number },
): Promise<number> {
  // A firing's operation is recorded before its firing row and ends after
  // it, so an operation not yet ended covers both, and the window between.
  const unneeded = Prisma.sql`
    NOT EXISTS (SELECT 1 FROM cloud_workflow_schedules c WHERE c.snapshot_id = s.id)
    AND NOT EXISTS (
      SELECT 1 FROM web_core_operations o
       WHERE o.caller = 'cloud-schedules'
         AND o.status = 'QUEUED'::"WebCoreOperationStatus"
         AND o.start_params -> 'cloudSchedule' ->> 'userId' = s.user_id::text
         AND o.start_params -> 'cloudSchedule' -> 'launch' -> 'workflow' ->> 'contentHash' = s.content_hash
         AND (o.start_params -> 'cloudSchedule' -> 'launch' -> 'workflow' ->> 'packageDigest')
             IS NOT DISTINCT FROM s.package_digest)`;
  return 'snapshotId' in scope
    ? tx.$executeRaw(Prisma.sql`
        DELETE FROM cloud_workflow_snapshots s
         WHERE s.id = ${scope.snapshotId} AND ${unneeded}`)
    : tx.$executeRaw(Prisma.sql`
        DELETE FROM cloud_workflow_snapshots s
         WHERE s.id IN (
           SELECT s.id FROM cloud_workflow_snapshots s
            WHERE ${unneeded}
            ORDER BY s.id LIMIT ${scope.limit})`);
}

export const PRISMA_PIPELINE_SCHEDULE_STORE: PipelineScheduleStore<Transaction> =
  {
    count(tx, userId) {
      return tx.cloudWorkflowSchedule.count({ where: { userId } });
    },

    async create(tx, input) {
      // Checked first: a unique violation would abort the transaction the
      // receipt commits in. A concurrent create still hits the key.
      const existing = await tx.cloudWorkflowSchedule.findUnique({
        where: {
          userId_sourceRecordId: {
            userId: input.userId,
            sourceRecordId: input.sourceRecordId,
          },
        },
        select: { externalId: true },
      });
      if (existing !== null) return { taken: existing.externalId };
      const record = await tx.cloudWorkflowSchedule.create({
        data: {
          userId: input.userId,
          runOwner: input.runOwner,
          name: input.name,
          sourcePipelineId: input.sourcePipelineId,
          sourceRecordId: input.sourceRecordId,
          ...(await workflowColumns(tx, input.userId, input.workflow)),
          ...triggerColumns(input.trigger),
          runCondition: input.runCondition,
          enabled: input.enabled,
          inputs: { ...input.inputs },
          destination: input.destination,
          firedThrough: input.firedThrough,
        },
        select: PIPELINE_SCHEDULE_SELECT,
      });
      return pipelineScheduleRowOf(record);
    },

    async findBySourceRecord(userId, sourceRecordId) {
      const existing = await prisma.cloudWorkflowSchedule.findUnique({
        where: { userId_sourceRecordId: { userId, sourceRecordId } },
        select: { externalId: true },
      });
      return existing?.externalId ?? null;
    },

    async get(userId, scheduleId) {
      const record = await prisma.cloudWorkflowSchedule.findFirst({
        where: { userId, externalId: scheduleId },
        select: PIPELINE_SCHEDULE_SELECT,
      });
      return record === null ? null : pipelineScheduleRowOf(record);
    },

    async list(userId, filter, after, limit) {
      const records = await prisma.cloudWorkflowSchedule.findMany({
        where: {
          userId,
          ...(filter.sourcePipelineId === undefined
            ? {}
            : { sourcePipelineId: filter.sourcePipelineId }),
          ...(filter.sourceRecordId === undefined
            ? {}
            : { sourceRecordId: filter.sourceRecordId }),
          ...(filter.runOwner === undefined
            ? {}
            : { runOwner: filter.runOwner }),
          ...(after === null
            ? {}
            : {
                OR: [
                  { createdAt: { gt: after.createdAt } },
                  {
                    createdAt: after.createdAt,
                    externalId: { gt: after.scheduleId },
                  },
                ],
              }),
        },
        orderBy: [{ createdAt: 'asc' }, { externalId: 'asc' }],
        take: limit,
        select: PIPELINE_SCHEDULE_SELECT,
      });
      return records.map(pipelineScheduleRowOf);
    },

    async update(tx, userId, scheduleId, expectedRevision, change) {
      const current = await tx.cloudWorkflowSchedule.findFirst({
        where: { userId, externalId: scheduleId },
        select: { id: true, revision: true, snapshotId: true },
      });
      if (current === null) return null;
      if (current.revision !== expectedRevision) return 'conflict';
      const workflow =
        change.workflow === undefined
          ? {}
          : await workflowColumns(tx, userId, change.workflow);
      const written = await tx.cloudWorkflowSchedule.updateMany({
        where: { id: current.id, revision: expectedRevision },
        data: {
          revision: { increment: 1 },
          ...(change.runOwner === undefined
            ? {}
            : { runOwner: change.runOwner }),
          ...(change.name === undefined ? {} : { name: change.name }),
          ...workflow,
          ...(change.trigger === undefined
            ? {}
            : triggerColumns(change.trigger)),
          ...(change.runCondition === undefined
            ? {}
            : { runCondition: change.runCondition }),
          ...(change.enabled === undefined ? {} : { enabled: change.enabled }),
          ...(change.inputs === undefined
            ? {}
            : { inputs: { ...change.inputs } }),
          ...(change.destination === undefined
            ? {}
            : { destination: change.destination }),
        },
      });
      if (written.count === 0) return 'conflict';
      if (change.workflow !== undefined)
        await dropUnpinnedSnapshot(tx, current.snapshotId);
      const record = await tx.cloudWorkflowSchedule.findUniqueOrThrow({
        where: { id: current.id },
        select: PIPELINE_SCHEDULE_SELECT,
      });
      return pipelineScheduleRowOf(record);
    },

    async delete(tx, userId, scheduleId, expectedRevision) {
      // Locked first (CAN-6917): a slot the scheduler counts toward
      // `fired_through` while the delete runs either lands before this read,
      // and is answered, or waits for the delete and finds no row.
      await tx.$queryRaw(Prisma.sql`
        SELECT id FROM cloud_workflow_schedules
         WHERE user_id = ${userId} AND external_id = ${scheduleId}::uuid
         FOR UPDATE`);
      const record = await tx.cloudWorkflowSchedule.findFirst({
        where: { userId, externalId: scheduleId },
        select: PIPELINE_SCHEDULE_SELECT,
      });
      if (record === null) return null;
      if (
        expectedRevision !== undefined &&
        record.revision !== expectedRevision
      )
        return 'conflict';
      const deleted = await tx.cloudWorkflowSchedule.deleteMany({
        where: { id: record.id, revision: record.revision },
      });
      if (deleted.count === 0) return 'conflict';
      await dropUnpinnedSnapshot(tx, record.snapshotId);
      return pipelineScheduleRowOf(record);
    },
  };

/** The production key store: each write commits with its receipt. */
const idempotent: PipelineScheduleIdempotency<Transaction> = (
  session,
  operation,
  key,
  params,
  run,
) =>
  withTransactionalIdempotency(
    session,
    { name: operation.name, result: PipelineScheduleResultSchema },
    key,
    params,
    run,
  );

export const webCorePipelineScheduleService: PipelineScheduleService =
  createPipelineScheduleService({
    store: PRISMA_PIPELINE_SCHEDULE_STORE,
    definitions: createCloudRunDefinitionGet(
      PRISMA_CLOUD_RUN_DEFINITION_SOURCES,
    ),
    enabled: cloudPipelineRunsEnabled,
    idempotent,
  });

/** Every schedule operation, each behind the rollout flag the manifest reports. */
export const WEB_CORE_PIPELINE_SCHEDULE_OPERATIONS: Readonly<
  Record<CorePipelineScheduleOperation, WebCoreDomainOperation>
> = {
  'core.pipeline.schedule.create': defineWebCoreOperation(
    'core.pipeline.schedule.create',
    INSTRUCTIONS['core.pipeline.schedule.create'],
    ({ session, params }) =>
      webCorePipelineScheduleService.create(session, params),
    cloudPipelineRunsEnabled,
  ),
  'core.pipeline.schedule.get': defineWebCoreOperation(
    'core.pipeline.schedule.get',
    QUERIES['core.pipeline.schedule.get'],
    ({ session, params }) =>
      webCorePipelineScheduleService.get(session, params),
    cloudPipelineRunsEnabled,
  ),
  'core.pipeline.schedule.list': defineWebCoreOperation(
    'core.pipeline.schedule.list',
    QUERIES['core.pipeline.schedule.list'],
    ({ session, params }) =>
      webCorePipelineScheduleService.list(session, params),
    cloudPipelineRunsEnabled,
  ),
  'core.pipeline.schedule.update': defineWebCoreOperation(
    'core.pipeline.schedule.update',
    INSTRUCTIONS['core.pipeline.schedule.update'],
    ({ session, params }) =>
      webCorePipelineScheduleService.update(session, params),
    cloudPipelineRunsEnabled,
  ),
  'core.pipeline.schedule.delete': defineWebCoreOperation(
    'core.pipeline.schedule.delete',
    INSTRUCTIONS['core.pipeline.schedule.delete'],
    ({ session, params }) =>
      webCorePipelineScheduleService.delete(session, params),
    cloudPipelineRunsEnabled,
  ),
};
