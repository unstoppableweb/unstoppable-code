// ---------------------------------------------------------------------------
// The cloud hooks' store (CAN-6882, plan CP-48) over Prisma: a hook run is a
// `core.initiatedWork.run` web core operation, keyed by its receipt, and its
// actions are `web_core_cloud_hook_firings` rows. See `cloud-hooks.ts` for
// the rules.
//
// A launch decision for a worktree runs under a transaction-scoped advisory
// lock on that worktree, so two drains never both start a firing that must
// run alone: the second sees the first's claim. A worktree's active runs are
// its cloud runs not yet ended, read by their owners' index: the project's
// person and, for an organization project, the organization.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  OperationOriginSchema,
  type InitiatedWorkHookOriginContext,
  type OperationOwner,
} from '@canopy/protocol/canopy-core';
import { Prisma } from '../../../generated/client';
import type {
  WebCoreCloudHookFiring as FiringRow,
  WebCoreCloudHookFiringStatus as FiringRowStatus,
} from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { CLOUD_HOOK_ACTIONS_MAX } from './cloud-hook-config';
import {
  CLOUD_RUN_PRECOMMIT_FAILURE_EVENT,
  type CloudRunPrecommitLogEntry,
} from './cloud-run-precommit';
import {
  CLOUD_HOOK_CALLER,
  CLOUD_HOOK_RUN_KIND,
  CloudHookEventSchema,
  cloudHookEventReceiptKey,
  cloudHookStartKey,
  type CloudHookEvent,
  type CloudHookFiring,
  type CloudHookFiringDraft,
  type CloudHookFiringStatus,
  type CloudHookStore,
  type CloudHookStoredLaunch,
  type CloudHookWorktree,
} from './cloud-hooks';
import { webCorePrincipalId } from './identity';
import {
  WEB_CORE_PIPELINE_RUN_KIND,
  WebCoreRunRecordError,
  createWebCoreOperation,
  getWebCoreOperation,
  updateWebCoreOperation,
} from './run-records';

const STATUS_TO_ROW: Readonly<Record<CloudHookFiringStatus, FiringRowStatus>> =
  {
    waiting: 'WAITING',
    launching: 'LAUNCHING',
    launched: 'LAUNCHED',
    skipped: 'SKIPPED',
    refused: 'REFUSED',
    failed: 'FAILED',
  };

const STATUS_FROM_ROW: Readonly<
  Record<FiringRowStatus, CloudHookFiringStatus>
> = {
  WAITING: 'waiting',
  LAUNCHING: 'launching',
  LAUNCHED: 'launched',
  SKIPPED: 'skipped',
  REFUSED: 'refused',
  FAILED: 'failed',
};

const StoredLaunchSchema = z.strictObject({
  definitionId: z.string().min(1).max(512),
  runOwner: z.string().max(64),
  inputs: z.record(z.string(), z.string()),
  origin: OperationOriginSchema,
});

function launchOf(
  value: Prisma.JsonValue | null,
): CloudHookStoredLaunch | null {
  if (value === null) return null;
  const parsed = StoredLaunchSchema.safeParse(value);
  // A launch that no longer parses has nothing to start: it is refused.
  return parsed.success ? parsed.data : null;
}

function launchJson(
  launch: CloudHookStoredLaunch | null,
): Prisma.InputJsonValue | typeof Prisma.DbNull {
  if (launch === null) return Prisma.DbNull;
  // Plain JSON by construction: strings, and the origin's JSON values.
  const value: unknown = JSON.parse(JSON.stringify(launch));
  return z.json().parse(value) ?? Prisma.DbNull;
}

const DraftSchema = z.strictObject({
  actionIndex: z.int().min(0),
  status: z.enum(['waiting', 'skipped', 'refused']),
  allowConcurrency: z.boolean(),
  launch: StoredLaunchSchema.nullable(),
  message: z.string().nullable(),
  failureCode: z.string().nullable(),
});

/**
 * A hook run's `startParams`: where its actions run and the drafts its
 * event recorded, so its firings can be made from it alone.
 */
const RunStartSchema = z.strictObject({
  cloudHook: z.strictObject({
    v: z.literal(1),
    worktreeId: z.string().uuid(),
    projectId: z.string().uuid(),
    userId: z.int(),
    drafts: z.array(DraftSchema).max(CLOUD_HOOK_ACTIONS_MAX),
  }),
});
type RunStart = z.output<typeof RunStartSchema>['cloudHook'];

function runStartOf(
  worktree: CloudHookWorktree,
  drafts: readonly CloudHookFiringDraft[],
): z.output<typeof RunStartSchema> {
  // Plain JSON by construction: strings, numbers and the origin's values.
  const value: unknown = JSON.parse(
    JSON.stringify({
      v: 1,
      worktreeId: worktree.worktreeId,
      projectId: worktree.projectId,
      userId: worktree.userId,
      drafts,
    }),
  );
  return { cloudHook: RunStartSchema.shape.cloudHook.parse(value) };
}

/** A run's firings from its recorded start; one statement, so all or none. */
async function insertRecordedFirings(
  operationRowId: number,
  start: RunStart,
): Promise<void> {
  if (start.drafts.length === 0) return;
  await prisma.webCoreCloudHookFiring.createMany({
    data: start.drafts.map((draft) => ({
      webCoreOperationId: operationRowId,
      actionIndex: draft.actionIndex,
      worktreeId: start.worktreeId,
      projectId: start.projectId,
      userId: start.userId,
      status: STATUS_TO_ROW[draft.status],
      allowConcurrency: draft.allowConcurrency,
      launch: launchJson(draft.launch),
      message: draft.message === null ? null : bounded(draft.message),
      failureCode: draft.failureCode,
    })),
    // An action a first try recorded stays as it is.
    skipDuplicates: true,
  });
}

/** How long a dispatched or failed event is kept. */
const EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const DueWorktreesSchema = z.array(z.object({ worktree_id: z.string() }));

type FiringWithOperation = FiringRow & {
  webCoreOperation: { externalId: string };
};

function toFiring(row: FiringWithOperation): CloudHookFiring {
  return {
    id: row.externalId,
    operationId: row.webCoreOperation.externalId,
    actionIndex: row.actionIndex,
    worktreeId: row.worktreeId,
    projectId: row.projectId,
    userId: row.userId,
    status: STATUS_FROM_ROW[row.status],
    allowConcurrency: row.allowConcurrency,
    launch: launchOf(row.launch),
    executionId: row.executionId,
    waited: row.waited,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt,
    leaseExpiresAt: row.leaseExpiresAt,
    claimToken: row.claimToken,
    message: row.message,
    failureCode: row.failureCode,
  };
}

const WITH_OPERATION = {
  webCoreOperation: { select: { externalId: true } },
} satisfies Prisma.WebCoreCloudHookFiringInclude;

const OPEN_STATUSES: FiringRowStatus[] = ['WAITING', 'LAUNCHING'];

const MESSAGE_MAX = 4096;

function bounded(message: string): string {
  return message.length > MESSAGE_MAX ? message.slice(0, MESSAGE_MAX) : message;
}

/** The owners a worktree's runs are recorded under. */
async function worktreeRunOwners(
  tx: Prisma.TransactionClient,
  worktreeId: string,
): Promise<OperationOwner[]> {
  const row = await tx.cloudWorktree.findUnique({
    where: { externalId: worktreeId },
    select: {
      cloudWorkspace: {
        select: {
          account: {
            select: {
              user: {
                select: {
                  externalId: true,
                  isAnonymous: true,
                  isServiceAccount: true,
                },
              },
            },
          },
          ownerOrganization: { select: { externalId: true } },
        },
      },
    },
  });
  if (row === null) return [];
  const owners: OperationOwner[] = [];
  const principalId = webCorePrincipalId(row.cloudWorkspace.account.user);
  if (principalId !== null) owners.push({ kind: 'principal', id: principalId });
  const organization = row.cloudWorkspace.ownerOrganization;
  if (organization !== null)
    owners.push({ kind: 'organization', id: organization.externalId });
  return owners;
}

const ActiveRunKeysSchema = z.array(
  z.object({ idempotency_key: z.string().nullable() }),
);

/**
 * Bounds the active-run read. Admission caps a worktree's runs far below
 * it; past it, a firing whose own run went unread only waits.
 */
const CLOUD_HOOK_ACTIVE_RUNS_MAX = 1000;

/**
 * The start keys of the worktree's cloud runs not yet ended, each once. The
 * planner tells a firing's own run, which its keyed retry answers or admits
 * (a start whose admission failed left it queued), from the others.
 */
async function activeRunKeysOf(
  tx: Prisma.TransactionClient,
  worktreeId: string,
): Promise<(string | null)[]> {
  const owners = await worktreeRunOwners(tx, worktreeId);
  if (owners.length === 0) return [];
  const ownerMatch = Prisma.join(
    owners.map(
      (owner) =>
        Prisma.sql`("owner_kind" = ${owner.kind} AND "owner_id" = ${owner.id})`,
    ),
    ' OR ',
  );
  const rows = ActiveRunKeysSchema.parse(
    await tx.$queryRaw(Prisma.sql`
      SELECT DISTINCT "idempotency_key" FROM "web_core_operations"
       WHERE (${ownerMatch})
         AND "kind" = ${WEB_CORE_PIPELINE_RUN_KIND}
         AND "status" IN ('QUEUED'::"WebCoreOperationStatus",
           'RUNNING'::"WebCoreOperationStatus", 'PAUSED'::"WebCoreOperationStatus")
         AND "start_params" -> 'location' ->> 'worktreeId' = ${worktreeId}
       LIMIT ${CLOUD_HOOK_ACTIVE_RUNS_MAX}
    `),
  );
  return rows.map((row) => row.idempotency_key);
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const WorktreeIdSchema = z.string().uuid();

function cloudHookEventRow(
  receiptKey: string,
  event: CloudHookEvent,
  now: Date,
) {
  // Plain JSON by construction: the event's strings and numbers.
  const value: unknown = JSON.parse(JSON.stringify(event));
  return {
    receiptKey,
    occurrenceKey: event.occurrenceKey,
    event: z.json().parse(value) ?? {},
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Accepts hook events in the caller's transaction, each once by its
 * receipt, as `enqueueEvent` does: the PR sweep's hooks accept a look's
 * events with the state that names them (CAN-6882).
 */
export async function acceptCloudHookEvents(
  tx: Prisma.TransactionClient,
  events: readonly CloudHookEvent[],
  now: Date,
): Promise<void> {
  if (events.length === 0) return;
  await tx.webCoreCloudHookEvent.createMany({
    data: events.map((event) =>
      cloudHookEventRow(cloudHookEventReceiptKey(event), event, now),
    ),
    skipDuplicates: true,
  });
}

export const PRISMA_CLOUD_HOOK_STORE: CloudHookStore = {
  async worktree(worktreeId) {
    const parsed = WorktreeIdSchema.safeParse(worktreeId);
    if (!parsed.success) return null;
    const row = await prisma.cloudWorktree.findUnique({
      where: { externalId: parsed.data.toLowerCase() },
      select: {
        externalId: true,
        label: true,
        state: true,
        archivedAt: true,
        purgedAt: true,
        cloudWorkspace: {
          select: {
            externalId: true,
            archivedAt: true,
            purgedAt: true,
            account: {
              select: {
                userId: true,
                user: {
                  select: {
                    externalId: true,
                    isAnonymous: true,
                    isServiceAccount: true,
                  },
                },
              },
            },
            ownerOrganization: { select: { externalId: true } },
          },
        },
      },
    });
    if (
      row === null ||
      row.state !== 'READY' ||
      row.archivedAt !== null ||
      row.purgedAt !== null ||
      row.cloudWorkspace.archivedAt !== null ||
      row.cloudWorkspace.purgedAt !== null
    )
      return null;
    const principalId = webCorePrincipalId(row.cloudWorkspace.account.user);
    if (principalId === null) return null;
    const organization = row.cloudWorkspace.ownerOrganization;
    const projectOwner: InitiatedWorkHookOriginContext['projectOwner'] =
      organization === null
        ? { kind: 'personal' }
        : { kind: 'organization', organizationId: organization.externalId };
    return {
      worktreeId: row.externalId,
      projectId: row.cloudWorkspace.externalId,
      name: row.label,
      userId: row.cloudWorkspace.account.userId,
      principalId,
      runOwner:
        organization === null
          ? 'personal'
          : `org:${organization.externalId.toLowerCase()}`,
      operationOwner:
        organization === null
          ? { kind: 'principal', id: principalId }
          : { kind: 'organization', id: organization.externalId },
      projectOwner,
    } satisfies CloudHookWorktree;
  },

  async recordRun({ receiptKey, worktree, origin, drafts, now }) {
    const { operation, created } = await createWebCoreOperation({
      kind: CLOUD_HOOK_RUN_KIND,
      status: 'queued',
      scope: {
        workspaceId: worktree.projectId,
        worktreeId: worktree.worktreeId,
      },
      owner: worktree.operationOwner,
      origin,
      // No person asked: the hook did, for the project's owner.
      initiatorId: null,
      receipt: {
        caller: CLOUD_HOOK_CALLER,
        idempotencyKey: receiptKey,
        fingerprint: sha256(receiptKey),
      },
      // The actions travel with the receipt, so a replay restores them.
      startParams: runStartOf(worktree, drafts),
      now,
    });
    const operationId = operation.record.operationId;
    const recorded = RunStartSchema.safeParse(operation.startParams);
    if (!recorded.success)
      throw new WebCoreRunRecordError(
        'invalid',
        'The hook run names no actions.',
      );
    const row = await prisma.webCoreOperation.findUnique({
      where: { externalId: operationId },
      select: { id: true },
    });
    if (row === null)
      throw new WebCoreRunRecordError('not_found', 'No such hook run.');
    await insertRecordedFirings(row.id, recorded.data.cloudHook);
    return { operationId, created };
  },

  async restoreOrphans(cutoff, limit) {
    const rows = await prisma.webCoreOperation.findMany({
      where: {
        caller: CLOUD_HOOK_CALLER,
        kind: CLOUD_HOOK_RUN_KIND,
        status: 'QUEUED',
        createdAt: { lte: cutoff },
        hookFirings: { none: {} },
      },
      select: { id: true, startParams: true },
      orderBy: { id: 'asc' },
      take: limit,
    });
    let restored = 0;
    for (const row of rows) {
      const recorded = RunStartSchema.safeParse(row.startParams);
      if (!recorded.success || recorded.data.cloudHook.drafts.length === 0)
        continue;
      await insertRecordedFirings(row.id, recorded.data.cloudHook);
      restored += 1;
    }
    return restored;
  },

  async enqueueEvent({ receiptKey, event, now }) {
    await prisma.webCoreCloudHookEvent.createMany({
      data: [cloudHookEventRow(receiptKey, event, now)],
      // An event accepted before stays as it is.
      skipDuplicates: true,
    });
  },

  async dueEvents(now, limit) {
    const rows = await prisma.webCoreCloudHookEvent.findMany({
      where: {
        status: 'PENDING',
        OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
      },
      select: { receiptKey: true, event: true, attempts: true },
      orderBy: { id: 'asc' },
      take: limit,
    });
    return rows.map((row) => {
      const event = CloudHookEventSchema.safeParse(row.event);
      return {
        receiptKey: row.receiptKey,
        event: event.success ? event.data : null,
        attempts: row.attempts,
      };
    });
  },

  async settleEvent(receiptKey, change) {
    await prisma.webCoreCloudHookEvent.updateMany({
      where: { receiptKey, status: 'PENDING' },
      data:
        change.status === 'dispatched'
          ? { status: 'DISPATCHED', nextAttemptAt: null, message: null }
          : change.status === 'failed'
            ? {
                status: 'FAILED',
                nextAttemptAt: null,
                message: bounded(change.message),
              }
            : {
                attempts: change.attempts,
                nextAttemptAt: change.nextAttemptAt,
                message: bounded(change.message),
              },
    });
  },

  async unsettledRuns(limit) {
    const rows = await prisma.webCoreOperation.findMany({
      where: {
        caller: CLOUD_HOOK_CALLER,
        kind: CLOUD_HOOK_RUN_KIND,
        status: 'QUEUED',
        hookFirings: { some: {}, none: { status: { in: OPEN_STATUSES } } },
      },
      select: { externalId: true },
      orderBy: { id: 'asc' },
      take: limit,
    });
    return rows.map((row) => row.externalId);
  },

  async firingsOf(operationId) {
    const rows = await prisma.webCoreCloudHookFiring.findMany({
      where: { webCoreOperation: { externalId: operationId } },
      include: WITH_OPERATION,
      orderBy: { actionIndex: 'asc' },
    });
    return rows.map(toFiring);
  },

  async dueWorktrees(now, limit) {
    // The worktree whose due firing waited longest comes first; a firing
    // that waits behind work is put off (`recheckAt`), so it leaves the due
    // set and never holds the others' turn.
    const rows = DueWorktreesSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        SELECT "worktree_id"::text AS "worktree_id"
          FROM "web_core_cloud_hook_firings"
         WHERE ("status" = 'WAITING'::"WebCoreCloudHookFiringStatus"
                AND ("next_attempt_at" IS NULL OR "next_attempt_at" <= ${now}))
            OR ("status" = 'LAUNCHING'::"WebCoreCloudHookFiringStatus"
                AND "lease_expires_at" <= ${now})
         GROUP BY "worktree_id"
         ORDER BY min(coalesce("next_attempt_at", "lease_expires_at", "created_at"))
         LIMIT ${limit}
      `),
    );
    return rows.map((row) => row.worktree_id);
  },

  async claim({ worktreeId, now, leaseUntil, recheckAt, plan }) {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`cloud-hook:${worktreeId}`}, 0))`;
      const rows = await tx.webCoreCloudHookFiring.findMany({
        where: { worktreeId, status: { in: OPEN_STATUSES } },
        include: WITH_OPERATION,
        orderBy: { id: 'asc' },
      });
      if (rows.length === 0) return [];
      const firings = rows.map(toFiring);
      const decided = plan({
        firings,
        activeRunKeys: await activeRunKeysOf(tx, worktreeId),
        now,
      });
      if (decided.wait.length > 0)
        // A lapsed claim that waits gives up its claim: its start settles
        // nothing now.
        await tx.webCoreCloudHookFiring.updateMany({
          where: { externalId: { in: [...decided.wait] } },
          data: {
            status: 'WAITING',
            leaseExpiresAt: null,
            claimToken: null,
            waited: true,
            nextAttemptAt: recheckAt,
          },
        });
      if (decided.launch.length === 0) return [];
      // One token per claim: only this claim settles what it launches.
      const claimToken = randomUUID();
      await tx.webCoreCloudHookFiring.updateMany({
        where: { externalId: { in: [...decided.launch] } },
        data: { status: 'LAUNCHING', leaseExpiresAt: leaseUntil, claimToken },
      });
      const launching = new Set(decided.launch);
      return firings
        .filter((firing) => launching.has(firing.id))
        .map((firing) => ({
          ...firing,
          status: 'launching' as const,
          leaseExpiresAt: leaseUntil,
          claimToken,
        }));
    });
  },

  async settle(firing, change) {
    if (firing.claimToken === null) return false;
    // A claim another drain took over since settles nothing.
    const held = {
      externalId: firing.id,
      status: 'LAUNCHING' as const,
      claimToken: firing.claimToken,
    };
    const released = { leaseExpiresAt: null, claimToken: null };
    const data: Prisma.WebCoreCloudHookFiringUpdateManyMutationInput =
      change.status === 'launched'
        ? {
            ...released,
            status: 'LAUNCHED',
            executionId: change.executionId,
            nextAttemptAt: null,
            message: null,
          }
        : change.status === 'waiting'
          ? {
              ...released,
              status: 'WAITING',
              attempts: change.attempts,
              nextAttemptAt: change.nextAttemptAt,
              message: bounded(change.message),
            }
          : {
              ...released,
              status: STATUS_TO_ROW[change.status],
              message: bounded(change.message),
              failureCode: change.failureCode.slice(0, 512),
              nextAttemptAt: null,
            };
    const { count } = await prisma.webCoreCloudHookFiring.updateMany({
      where: held,
      data,
    });
    return count > 0;
  },

  async completeRun({ operationId, record, failure, now }) {
    const operation = await getWebCoreOperation(operationId);
    if (operation === null) return;
    const { status, revision } = operation.record;
    if (status === 'completed' || status === 'failed' || status === 'cancelled')
      return;
    try {
      await updateWebCoreOperation({
        operationId,
        expectedRevision: revision,
        ...(failure === null
          ? { status: 'completed', outcome: record }
          : { status: 'failed', error: failure }),
        now,
      });
    } catch (error) {
      // Another drain ended it first with the same record.
      if (error instanceof WebCoreRunRecordError && error.code === 'conflict')
        return;
      throw error;
    }
  },

  async recordedRunOf(firing) {
    const run = await prisma.webCoreOperation.findFirst({
      where: {
        kind: WEB_CORE_PIPELINE_RUN_KIND,
        idempotencyKey: cloudHookStartKey(firing.id),
        startParams: {
          path: ['location', 'worktreeId'],
          equals: firing.worktreeId,
        },
      },
      select: { externalId: true },
    });
    return run?.externalId ?? null;
  },

  async sweepExpired(now, limit) {
    const rows = await prisma.webCoreOperation.findMany({
      where: {
        caller: CLOUD_HOOK_CALLER,
        kind: CLOUD_HOOK_RUN_KIND,
        retainUntil: { lte: now },
        status: { in: ['COMPLETED', 'FAILED', 'CANCELLED'] },
      },
      select: { id: true },
      orderBy: { retainUntil: 'asc' },
      take: limit,
    });
    // Its firings go with it (ON DELETE CASCADE).
    const runs =
      rows.length === 0
        ? 0
        : (
            await prisma.webCoreOperation.deleteMany({
              where: { id: { in: rows.map((row) => row.id) } },
            })
          ).count;
    const events = await prisma.webCoreCloudHookEvent.findMany({
      where: {
        status: { in: ['DISPATCHED', 'FAILED'] },
        updatedAt: { lte: new Date(now.getTime() - EVENT_RETENTION_MS) },
      },
      select: { id: true },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
    if (events.length === 0) return runs;
    const { count } = await prisma.webCoreCloudHookEvent.deleteMany({
      where: { id: { in: events.map((event) => event.id) } },
    });
    return runs + count;
  },
};

const PrecommitLogRowsSchema = z.array(
  z.object({
    operation_id: z.string(),
    source_event_id: z.string(),
    payload: z.unknown(),
    origin: z.unknown(),
    start_params: z.unknown(),
  }),
);

/**
 * Recorded pre-commit failures of cloud worktree runs since `since` whose
 * hook event wasn't accepted (CAN-6882), oldest first: never a local
 * worktree's run or a run a pre-commit hook started, which fire nothing.
 */
export async function readUnacceptedCloudRunPrecommitFailures(
  since: Date,
  limit: number,
): Promise<CloudRunPrecommitLogEntry[]> {
  const rows = PrecommitLogRowsSchema.parse(
    await prisma.$queryRaw(Prisma.sql`
      SELECT o."external_id"::text AS "operation_id",
             e."source_event_id", e."payload", o."origin", o."start_params"
        FROM "web_core_execution_events" e
        JOIN "web_core_operations" o ON o."id" = e."operation_id"
       WHERE e."type" = ${CLOUD_RUN_PRECOMMIT_FAILURE_EVENT}
         AND e."created_at" >= ${since}
         AND o."start_params" -> 'location' ->> 'kind' = 'worktree'
         AND o."start_params" -> 'location' -> 'head' IS NULL
         AND NOT (o."origin" ->> 'kind' = 'hook'
                  AND o."origin" -> 'context' ->> 'triggerName' = 'worktree:precommit:failure')
         AND NOT EXISTS (
           SELECT 1 FROM "web_core_cloud_hook_events" h
            WHERE h."occurrence_key" =
              'precommit:' || o."external_id"::text || ':' || e."source_event_id")
       ORDER BY e."created_at"
       LIMIT ${limit}
    `),
  );
  return rows.map((row) => ({
    operationId: row.operation_id,
    sourceEventId: row.source_event_id,
    payload: row.payload,
    origin: row.origin,
    startParams: row.start_params,
  }));
}
