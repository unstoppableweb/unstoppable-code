// ---------------------------------------------------------------------------
// The cloud schedules' store (CAN-6914, plan CP-46) over Prisma. See
// `cloud-schedules.ts` for the rules.
//
// - A tick leases due schedules with `FOR UPDATE SKIP LOCKED`, as the cloud
//   watcher poller leases watchers, and writes a schedule only while its
//   lease and revision still hold. The scheduler's writes are raw SQL so they
//   never move `updated_at`: the schedule's own changes keep it, and a
//   revision is armed from the last of them.
// - A slot is a `core.initiatedWork.run` web core operation keyed by its
//   receipt, with its start frozen in the operation's `startParams`, and one
//   `web_core_cloud_schedule_firings` row, unique per schedule and slot and
//   per operation, made from that start; a retry restores the first record's.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { INITIATED_WORK_GATES } from '@canopy/protocol/canopy-core';
import { Prisma } from '../../../generated/client';
import type {
  WebCoreCloudScheduleFiring as FiringRow,
  WebCoreCloudScheduleFiringStatus as FiringRowStatus,
} from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { CloudRunStartRequestSchema } from './cloud-run-service';
import { CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW } from './cloud-schedule-approval';
import { refuse } from './operations';
import {
  CLOUD_SCHEDULE_CALLER,
  CLOUD_SCHEDULE_RUN_KIND,
  CloudScheduleLaunchSchema,
  cloudScheduleStartKey,
  type CloudScheduleClaim,
  type CloudScheduleFiring,
  type CloudScheduleFiringStatus,
  type CloudScheduleStore,
} from './cloud-schedules';
import {
  PIPELINE_SCHEDULE_SELECT,
  deleteUnneededWorkflowSnapshots,
  pipelineScheduleRowOf,
} from './pipeline-schedules';
import {
  WEB_CORE_PIPELINE_RUN_KIND,
  WebCoreRunRecordError,
  createWebCoreOperation,
  getWebCoreOperation,
  updateWebCoreOperation,
} from './run-records';

const STATUS_FROM_ROW: Readonly<
  Record<FiringRowStatus, CloudScheduleFiringStatus>
> = {
  WAITING: 'waiting',
  LAUNCHING: 'launching',
  LAUNCHED: 'launched',
  SKIPPED: 'skipped',
  REFUSED: 'refused',
  FAILED: 'failed',
};

const STATUS_TO_ROW: Readonly<
  Record<CloudScheduleFiringStatus, FiringRowStatus>
> = {
  waiting: 'WAITING',
  launching: 'LAUNCHING',
  launched: 'LAUNCHED',
  skipped: 'SKIPPED',
  refused: 'REFUSED',
  failed: 'FAILED',
};

const GateSchema = z.enum(INITIATED_WORK_GATES);

/** The cancellation `abandonUnadmittedCloudRun` records. */
const AbandonedCancellationSchema = z.object({
  requestedBy: z.literal('cloud-schedules'),
});

/** A firing operation's `startParams`: its person and the start it froze. */
const RunStartSchema = z.strictObject({
  cloudSchedule: z.strictObject({
    v: z.literal(1),
    userId: z.int(),
    launch: CloudScheduleLaunchSchema,
  }),
});
type RunStart = z.output<typeof RunStartSchema>['cloudSchedule'];

function json(value: unknown): Prisma.InputJsonValue {
  // Plain JSON by construction: strings, numbers and nested records.
  return z.json().parse(JSON.parse(JSON.stringify(value))) ?? {};
}

const MESSAGE_MAX = 4096;

function bounded(message: string): string {
  return message.length > MESSAGE_MAX ? message.slice(0, MESSAGE_MAX) : message;
}

type FiringWithOperation = FiringRow & {
  webCoreOperation: { externalId: string };
};

const WITH_OPERATION = {
  webCoreOperation: { select: { externalId: true } },
} satisfies Prisma.WebCoreCloudScheduleFiringInclude;

function toFiring(row: FiringWithOperation): CloudScheduleFiring {
  const launch = CloudScheduleLaunchSchema.safeParse(row.launch);
  const startRequest =
    row.startRequest === null
      ? null
      : CloudRunStartRequestSchema.safeParse(row.startRequest);
  const gate = GateSchema.safeParse(row.gate);
  return {
    id: row.externalId,
    operationId: row.webCoreOperation.externalId,
    scheduleId: row.scheduleId,
    userId: row.userId,
    slotKey: row.slotKey,
    status: STATUS_FROM_ROW[row.status],
    launch: launch.success ? launch.data : null,
    worktreeId: row.worktreeId,
    executionId: row.executionId,
    startRequest: startRequest?.success === true ? startRequest.data : null,
    gate: gate.success ? gate.data : null,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt,
    leaseExpiresAt: row.leaseExpiresAt,
    claimToken: row.claimToken,
    message: row.message,
    failureCode: row.failureCode,
    createdAt: row.createdAt,
  };
}

/** A firing from its operation's recorded start; skipped when one exists. */
async function insertRecordedFiring(
  operationRowId: number,
  start: RunStart,
): Promise<void> {
  await prisma.webCoreCloudScheduleFiring.createMany({
    data: [
      {
        webCoreOperationId: operationRowId,
        scheduleId: start.launch.scheduleId,
        userId: start.userId,
        slotKey: start.launch.slot.key,
        status: 'WAITING',
        launch: json(start.launch),
      },
    ],
    skipDuplicates: true,
  });
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const ClaimedIdsSchema = z.array(z.object({ id: z.number() }));

const SCHEDULER_SELECT = {
  ...PIPELINE_SCHEDULE_SELECT,
  armedRevision: true,
  nextFireAt: true,
  nextFireSlot: true,
  lastFiredSlot: true,
} as const;

const ActiveRunKeysSchema = z.array(
  z.object({ idempotency_key: z.string().nullable() }),
);

/** Bounds the active-run read; a schedule has one active run at a time. */
const CLOUD_SCHEDULE_ACTIVE_RUNS_MAX = 100;

/**
 * Takes a firing's row lock in a run insert's transaction and refuses the
 * insert unless the firing is still launching: the unapproved skip takes the
 * same lock, so a scheduled start's run and that skip never both land
 * (CAN-5782).
 */
export async function lockLaunchingFiring(
  tx: Prisma.TransactionClient,
  firingId: string,
): Promise<void> {
  const [row] = FiringLockSchema.array().parse(
    await tx.$queryRaw(Prisma.sql`
      SELECT "status"::text AS "status", "claim_token"::text AS "claim_token"
        FROM "web_core_cloud_schedule_firings"
       WHERE "external_id" = ${firingId}::uuid
       FOR UPDATE
    `),
  );
  if (row?.status !== 'LAUNCHING')
    throw refuse(
      'failed_precondition',
      "This schedule's slot was already settled.",
      { code: 'core.pipeline.cloudRunRefused' },
    );
}

const FiringLockSchema = z.object({
  status: z.string(),
  claim_token: z.string().nullable(),
});

/** Whether a firing is still launching, so its start may record a run. */
export async function cloudScheduleFiringLaunching(
  firingId: string,
): Promise<boolean> {
  const firing = await prisma.webCoreCloudScheduleFiring.findUnique({
    where: { externalId: firingId },
    select: { status: true },
  });
  return firing?.status === 'LAUNCHING';
}

export const PRISMA_CLOUD_SCHEDULE_STORE: CloudScheduleStore = {
  async claimDue({ now, leaseOwner, leaseUntil, limit }) {
    if (limit <= 0) return [];
    const claimed = ClaimedIdsSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        WITH candidates AS (
          SELECT s.id FROM cloud_workflow_schedules s
           WHERE s.enabled
             AND (s.lease_expires_at IS NULL OR s.lease_expires_at <= ${now})
             AND (s.armed_revision IS DISTINCT FROM s.revision
                  OR s.next_fire_at <= ${now})
           ORDER BY coalesce(s.next_fire_at, s.updated_at) ASC, s.id ASC
           FOR UPDATE SKIP LOCKED
           LIMIT ${limit}
        )
        UPDATE cloud_workflow_schedules s
           SET lease_owner = ${leaseOwner}, lease_expires_at = ${leaseUntil}
          FROM candidates WHERE s.id = candidates.id
        RETURNING s.id
      `),
    );
    if (claimed.length === 0) return [];
    const rows = await prisma.cloudWorkflowSchedule.findMany({
      where: { id: { in: claimed.map((row) => row.id) }, leaseOwner },
      select: SCHEDULER_SELECT,
      orderBy: { id: 'asc' },
    });
    const claims: CloudScheduleClaim[] = [];
    for (const row of rows) {
      let schedule;
      try {
        schedule = pipelineScheduleRowOf(row);
      } catch {
        // A row the checks allow always maps; one that doesn't stays
        // leased until it lapses rather than fire as something else.
        continue;
      }
      claims.push({
        scheduleId: schedule.scheduleId,
        userId: schedule.userId,
        revision: schedule.revision,
        runOwner: schedule.runOwner,
        name: schedule.name,
        sourcePipelineId: schedule.sourcePipelineId,
        sourceRecordId: schedule.sourceRecordId,
        workflow: schedule.workflow,
        trigger: schedule.trigger,
        runCondition: schedule.runCondition,
        inputs: schedule.inputs,
        destination: schedule.destination,
        updatedAt: schedule.updatedAt,
        armedRevision: row.armedRevision,
        nextFireAt: row.nextFireAt,
        nextFireSlot: row.nextFireSlot,
        lastFiredSlot: row.lastFiredSlot,
        firedThrough: schedule.firedThrough,
        leaseOwner,
      });
    }
    return claims;
  },

  async arm(claim, slot) {
    const count = await prisma.$executeRaw(Prisma.sql`
      UPDATE cloud_workflow_schedules
         SET armed_revision = ${claim.revision},
             next_fire_at = ${slot?.at ?? null},
             next_fire_slot = ${slot?.key ?? null}
       WHERE external_id = ${claim.scheduleId}::uuid
         AND revision = ${claim.revision}
         AND lease_owner = ${claim.leaseOwner}
    `);
    return count > 0;
  },

  async recordFiring({ receiptKey, launch, userId, owner, origin, now }) {
    // The slot counts as fired before its firing exists (CAN-6917): a tick
    // that dies between the two loses the slot rather than letting a
    // desktop that takes the schedule back fire it again.
    await prisma.$executeRaw(Prisma.sql`
      UPDATE cloud_workflow_schedules
         SET fired_through = GREATEST(coalesce(fired_through, ${new Date(launch.slot.at)}), ${new Date(launch.slot.at)})
       WHERE external_id = ${launch.scheduleId}::uuid
    `);
    const { operation, created } = await createWebCoreOperation({
      kind: CLOUD_SCHEDULE_RUN_KIND,
      status: 'queued',
      scope: {},
      owner,
      origin,
      // No person asked: the schedule did, for its owner.
      initiatorId: null,
      receipt: {
        caller: CLOUD_SCHEDULE_CALLER,
        idempotencyKey: receiptKey,
        fingerprint: sha256(receiptKey),
      },
      // The start travels with the receipt, so a replay restores it.
      startParams: RunStartSchema.parse(
        // Plain JSON by construction: the start's strings and numbers.
        JSON.parse(JSON.stringify({ cloudSchedule: { v: 1, userId, launch } })),
      ),
      now,
    });
    const operationId = operation.record.operationId;
    const recorded = RunStartSchema.safeParse(operation.startParams);
    if (!recorded.success)
      throw new WebCoreRunRecordError(
        'invalid',
        'The schedule firing names no start.',
      );
    const row = await prisma.webCoreOperation.findUnique({
      where: { externalId: operationId },
      select: { id: true },
    });
    if (row === null)
      throw new WebCoreRunRecordError('not_found', 'No such schedule firing.');
    await insertRecordedFiring(row.id, recorded.data.cloudSchedule);
    return { operationId, created };
  },

  async advance(claim, fired, next, now) {
    const count = await prisma.$executeRaw(Prisma.sql`
      UPDATE cloud_workflow_schedules
         SET last_fired_slot = ${fired.key},
             last_fired_at = ${now},
             next_fire_at = ${next?.at ?? null},
             next_fire_slot = ${next?.key ?? null},
             lease_owner = NULL,
             lease_expires_at = NULL
       WHERE external_id = ${claim.scheduleId}::uuid
         AND revision = ${claim.revision}
         AND lease_owner = ${claim.leaseOwner}
    `);
    return count > 0;
  },

  async release(claim) {
    await prisma.$executeRaw(Prisma.sql`
      UPDATE cloud_workflow_schedules
         SET lease_owner = NULL, lease_expires_at = NULL
       WHERE external_id = ${claim.scheduleId}::uuid
         AND lease_owner = ${claim.leaseOwner}
    `);
  },

  async current(scheduleId) {
    const row = await prisma.cloudWorkflowSchedule.findUnique({
      where: { externalId: scheduleId },
      select: { enabled: true, revision: true },
    });
    return row;
  },

  async claimFirings({ now, leaseUntil, limit }) {
    if (limit <= 0) return [];
    // One token per claim: only this claim settles what it launches.
    const claimToken = randomUUID();
    // Claims are serialized, and each takes at most one firing of a
    // schedule, none while another of its firings holds a live claim: a
    // schedule's starts are decided one at a time, so its busy check and
    // its start act as one step and two drains never start two of its runs.
    const claimed = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'cloud-schedule-firings:claim'}, 0))`;
      return ClaimedIdsSchema.parse(
        await tx.$queryRaw(Prisma.sql`
          WITH due AS (
            SELECT DISTINCT ON (f.schedule_id) f.id, f.schedule_id,
                   coalesce(f.next_attempt_at, f.lease_expires_at, f.created_at) AS due_at
              FROM web_core_cloud_schedule_firings f
             WHERE ((f.status = 'WAITING'::"WebCoreCloudScheduleFiringStatus"
                     AND (f.next_attempt_at IS NULL OR f.next_attempt_at <= ${now}))
                 OR (f.status = 'LAUNCHING'::"WebCoreCloudScheduleFiringStatus"
                     AND f.lease_expires_at <= ${now}))
               AND NOT EXISTS (
                 SELECT 1 FROM web_core_cloud_schedule_firings held
                  WHERE held.schedule_id = f.schedule_id
                    AND held.status = 'LAUNCHING'::"WebCoreCloudScheduleFiringStatus"
                    AND held.lease_expires_at > ${now})
             ORDER BY f.schedule_id, f.created_at ASC, f.id ASC
          ),
          candidates AS (
            SELECT f.id FROM web_core_cloud_schedule_firings f
              JOIN due ON due.id = f.id
             ORDER BY due.due_at ASC, f.id ASC
             LIMIT ${limit}
             FOR UPDATE OF f SKIP LOCKED
          )
          UPDATE web_core_cloud_schedule_firings f
             SET status = 'LAUNCHING'::"WebCoreCloudScheduleFiringStatus",
                 lease_expires_at = ${leaseUntil},
                 claim_token = ${claimToken}::uuid,
                 updated_at = ${now}
            FROM candidates WHERE f.id = candidates.id
          RETURNING f.id
        `),
      );
    });
    if (claimed.length === 0) return [];
    const rows = await prisma.webCoreCloudScheduleFiring.findMany({
      where: { id: { in: claimed.map((row) => row.id) }, claimToken },
      include: WITH_OPERATION,
      orderBy: { id: 'asc' },
    });
    return rows.map(toFiring);
  },

  async prepareStart(firing, request) {
    if (firing.claimToken === null) return false;
    const { count } = await prisma.webCoreCloudScheduleFiring.updateMany({
      where: {
        externalId: firing.id,
        status: 'LAUNCHING',
        claimToken: firing.claimToken,
      },
      data: { startRequest: json(request) },
    });
    return count > 0;
  },

  async settle(firing, change) {
    if (firing.claimToken === null) return false;
    const held = {
      externalId: firing.id,
      status: 'LAUNCHING' as const,
      claimToken: firing.claimToken,
    };
    const released = { leaseExpiresAt: null, claimToken: null };
    const data: Prisma.WebCoreCloudScheduleFiringUpdateManyMutationInput =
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
              ...(change.worktreeId === undefined
                ? {}
                : { worktreeId: change.worktreeId }),
            }
          : {
              ...released,
              status: STATUS_TO_ROW[change.status],
              gate: change.gate,
              message: bounded(change.message),
              failureCode: change.failureCode?.slice(0, 512) ?? null,
              nextAttemptAt: null,
              // The cleanup intent, in the same write as the refusal.
              ...(change.worktreeId === undefined
                ? {}
                : { worktreeId: change.worktreeId }),
            };
    const { count } = await prisma.webCoreCloudScheduleFiring.updateMany({
      where: held,
      data,
    });
    return count > 0;
  },

  async activeRunKeys(scheduleId) {
    // Every owner's: a schedule moved to another owner keeps its last run.
    const rows = ActiveRunKeysSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        SELECT DISTINCT "idempotency_key" FROM "web_core_operations"
         WHERE "kind" = ${WEB_CORE_PIPELINE_RUN_KIND}
           AND "status" IN ('QUEUED'::"WebCoreOperationStatus",
             'RUNNING'::"WebCoreOperationStatus", 'PAUSED'::"WebCoreOperationStatus")
           AND "start_params" ->> 'scheduleId' = ${scheduleId}
         LIMIT ${CLOUD_SCHEDULE_ACTIVE_RUNS_MAX}
      `),
    );
    return rows.map((row) => row.idempotency_key);
  },

  async recordedRunOf(firingId) {
    const run = await prisma.webCoreOperation.findFirst({
      where: {
        kind: WEB_CORE_PIPELINE_RUN_KIND,
        idempotencyKey: cloudScheduleStartKey(firingId),
      },
      select: { externalId: true, status: true, cancellation: true },
    });
    if (run === null) return null;
    const cancellation = AbandonedCancellationSchema.safeParse(
      run.cancellation,
    );
    return {
      executionId: run.externalId,
      abandoned: run.status === 'CANCELLED' && cancellation.success,
    };
  },

  async firingOf(operationId) {
    const row = await prisma.webCoreCloudScheduleFiring.findFirst({
      where: { webCoreOperation: { externalId: operationId } },
      include: WITH_OPERATION,
    });
    return row === null ? null : toFiring(row);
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

  async unsettledRuns(limit) {
    const rows = await prisma.webCoreOperation.findMany({
      where: {
        caller: CLOUD_SCHEDULE_CALLER,
        kind: CLOUD_SCHEDULE_RUN_KIND,
        status: 'QUEUED',
        scheduleFiring: {
          status: { in: ['LAUNCHED', 'SKIPPED', 'REFUSED', 'FAILED'] },
        },
      },
      select: { externalId: true },
      orderBy: { id: 'asc' },
      take: limit,
    });
    return rows.map((row) => row.externalId);
  },

  async restoreOrphans(cutoff, limit) {
    const rows = await prisma.webCoreOperation.findMany({
      where: {
        caller: CLOUD_SCHEDULE_CALLER,
        kind: CLOUD_SCHEDULE_RUN_KIND,
        status: 'QUEUED',
        createdAt: { lte: cutoff },
        scheduleFiring: { is: null },
      },
      select: { id: true, startParams: true },
      orderBy: { id: 'asc' },
      take: limit,
    });
    let restored = 0;
    for (const row of rows) {
      const recorded = RunStartSchema.safeParse(row.startParams);
      if (!recorded.success) continue;
      await insertRecordedFiring(row.id, recorded.data.cloudSchedule);
      restored += 1;
    }
    return restored;
  },

  async settleUnapproved(firing, change) {
    const { claimToken } = firing;
    if (claimToken === null) return 'lost';
    return prisma.$transaction(async (tx) => {
      const [row] = FiringLockSchema.array().parse(
        await tx.$queryRaw(Prisma.sql`
          SELECT "status"::text AS "status", "claim_token"::text AS "claim_token"
            FROM "web_core_cloud_schedule_firings"
           WHERE "external_id" = ${firing.id}::uuid
           FOR UPDATE
        `),
      );
      if (row?.status !== 'LAUNCHING' || row.claim_token !== claimToken)
        return 'lost' as const;
      const run = await tx.webCoreOperation.findFirst({
        where: {
          kind: WEB_CORE_PIPELINE_RUN_KIND,
          idempotencyKey: cloudScheduleStartKey(firing.id),
        },
        select: { id: true },
      });
      if (run !== null) return 'run' as const;
      await tx.webCoreCloudScheduleFiring.update({
        where: { externalId: firing.id },
        data: {
          leaseExpiresAt: null,
          claimToken: null,
          status: 'SKIPPED',
          gate: 'executionContext',
          message: bounded(change.message),
          failureCode: change.failureCode.slice(0, 512),
          // From here they count and time its worktree cleanup's tries: due
          // now, in line behind cleanups that came due earlier.
          attempts: 0,
          nextAttemptAt: new Date(),
          ...(change.worktreeId === undefined
            ? {}
            : { worktreeId: change.worktreeId }),
        },
      });
      return 'settled' as const;
    });
  },

  async worktreeCreateInFlight(principalId, key) {
    const rows = await prisma.$queryRaw<unknown[]>(Prisma.sql`
      SELECT 1 FROM "web_core_idempotency_records"
       WHERE "principal" = ${principalId}
         AND "operation" = 'core.worktree.create'
         AND "key" = ${key}
         AND "outcome" = 'null'::jsonb
         AND "expires_at" > timezone('utc', now())
       LIMIT 1
    `);
    return rows.length > 0;
  },

  async pendingWorktreeCleanups(now, limit) {
    const rows = await prisma.webCoreCloudScheduleFiring.findMany({
      where: {
        status: 'SKIPPED',
        failureCode: CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW,
        worktreeId: { not: null },
        OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
      },
      include: WITH_OPERATION,
      orderBy: [
        { nextAttemptAt: { sort: 'asc', nulls: 'last' } },
        { id: 'asc' },
      ],
      take: limit,
    });
    return rows.map(toFiring);
  },

  async deferWorktreeCleanup(firingId, worktreeId, retry) {
    await prisma.webCoreCloudScheduleFiring.updateMany({
      where: {
        externalId: firingId,
        status: 'SKIPPED',
        failureCode: CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW,
        worktreeId,
      },
      data: { attempts: retry.attempts, nextAttemptAt: retry.nextAttemptAt },
    });
  },

  async finishWorktreeCleanup(firingId, worktreeId) {
    await prisma.webCoreCloudScheduleFiring.updateMany({
      where: {
        externalId: firingId,
        status: 'SKIPPED',
        failureCode: CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW,
        worktreeId,
      },
      data: { worktreeId: null },
    });
  },

  async sweepExpired(now, limit) {
    const rows = await prisma.webCoreOperation.findMany({
      where: {
        caller: CLOUD_SCHEDULE_CALLER,
        kind: CLOUD_SCHEDULE_RUN_KIND,
        retainUntil: { lte: now },
        status: { in: ['COMPLETED', 'FAILED', 'CANCELLED'] },
        // A firing still holding a worktree cleanup keeps its record until
        // the cleanup is done (CAN-5782).
        NOT: {
          scheduleFiring: {
            is: {
              status: 'SKIPPED',
              failureCode: CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW,
              worktreeId: { not: null },
            },
          },
        },
      },
      select: { id: true },
      orderBy: { retainUntil: 'asc' },
      take: limit,
    });
    // Its firing goes with it (ON DELETE CASCADE).
    const runs =
      rows.length === 0
        ? 0
        : (
            await prisma.webCoreOperation.deleteMany({
              where: { id: { in: rows.map((row) => row.id) } },
            })
          ).count;
    // A snapshot kept for a firing that settled since goes too.
    return runs + (await deleteUnneededWorkflowSnapshots(prisma, { limit }));
  },
};
