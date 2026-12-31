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

const AbandonedCancellationSchema = z.object({
  requestedBy: z.literal('cloud-schedules'),
});

const RunStartSchema = z.strictObject({
  cloudSchedule: z.strictObject({
    v: z.literal(1),
    userId: z.int(),
    launch: CloudScheduleLaunchSchema,
  }),
});
type RunStart = z.output<typeof RunStartSchema>['cloudSchedule'];

function json(value: unknown): Prisma.InputJsonValue {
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

const CLOUD_SCHEDULE_ACTIVE_RUNS_MAX = 100;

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
      initiatorId: null,
      receipt: {
        caller: CLOUD_SCHEDULE_CALLER,
        idempotencyKey: receiptKey,
        fingerprint: sha256(receiptKey),
      },
      startParams: RunStartSchema.parse(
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
    const claimToken = randomUUID();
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
    const runs =
      rows.length === 0
        ? 0
        : (
            await prisma.webCoreOperation.deleteMany({
              where: { id: { in: rows.map((row) => row.id) } },
            })
          ).count;
    return runs + (await deleteUnneededWorkflowSnapshots(prisma, { limit }));
  },
};
