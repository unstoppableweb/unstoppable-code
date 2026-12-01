// ---------------------------------------------------------------------------
// Where the run supervisor keeps its records (CAN-6619, plan CP-19):
// `web_core_run_supervisions`, one row per admitted cloud run.
//
// Supervisor workers share the table the way the digest, memory and routing
// backtest workers share theirs: a claim takes due rows whose claim lapsed
// with `FOR UPDATE SKIP LOCKED`, so two workers never step one run, and a
// worker that dies leaves its claims to lapse for the next. A save lands
// only while the saving worker holds the claim, so a worker whose claim
// another took over never overwrites the record that worker moved on; a
// wake that landed meanwhile keeps the earlier timer.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import { CloudRunLocationSchema } from './cloud-run-location';
import {
  Prisma,
  type WebCoreRunSupervisionPhase,
} from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  WORKER_PIPELINE_CONTROL_SOURCES,
  WorkerPipelinePauseResponseSchema,
} from '@canopy/protocol/canopy-core';
import { WEB_CORE_PIPELINE_RUN_KIND } from './run-records';
import {
  CLOUD_RUN_FAIL_MESSAGE_MAX,
  CLOUD_RUN_RELEASE_INTENTS,
  CLOUD_RUN_SUPERVISION_PHASES,
  newCloudRunSupervision,
  type CloudRunSupervision,
  type CloudRunSupervisionPhase,
  type CloudRunSupervisorActionKind,
} from './cloud-run-supervision';
import type {
  CloudRunSupervisionClaim,
  CloudRunSupervisionStore,
} from './cloud-run-supervisor';
import type { CloudRunSupervisionCensus } from './cloud-run-telemetry';

const PHASE_TO_ROW: Readonly<
  Record<CloudRunSupervisionPhase, WebCoreRunSupervisionPhase>
> = {
  pending: 'PENDING',
  provisioning: 'PROVISIONING',
  launching: 'LAUNCHING',
  running: 'RUNNING',
  releasing: 'RELEASING',
  paused: 'PAUSED',
  ended: 'ENDED',
};

const ACTION_KINDS = [
  'wait',
  'begin_incarnation',
  'place',
  'create_sandbox',
  'start_process',
  'launch_run',
  'renew_lease',
  'resume_in_place',
  'save_run',
  'cancel_run',
  'keep_run',
  'end_incarnation',
  'delete_sandbox',
  'record_run',
  'finish',
] as const satisfies readonly CloudRunSupervisorActionKind[];

const isoDate = z
  .string()
  .datetime()
  .transform((value) => new Date(value));

/**
 * The most waits a parked run records (CAN-6857): as many as a run's matrix
 * can run at once. A run with more never parks.
 */
export const CLOUD_RUN_PARKED_WAIT_KEYS_MAX = 256;

/** The record members kept in `state`, beside the indexed columns. */
const SupervisionStateSchema = z.strictObject({
  placement: z
    .strictObject({
      coreContextAccountId: z.string().min(1),
      coreBillingProfileId: z.string().min(1),
      vcpus: z
        .union([z.literal(1), z.literal(2), z.literal(4), z.literal(8)])
        .nullable(),
      // Absent from a placement pinned before part 9.
      memoryBytes: z.number().int().positive().nullable().optional(),
      runnerLayer: z.strictObject({ digest: z.string(), url: z.string() }),
      // Absent for a global run (CAN-6672).
      location: CloudRunLocationSchema.optional(),
      // A worktree run's root mount folder, read when it was placed.
      hostedMount: z.string().min(1).max(255).nullable().optional(),
      // When a worktree or Cowork incarnation was placed (CAN-6672).
      placedAt: z.string().datetime().optional(),
    })
    .nullable(),
  sandboxRetried: z.boolean(),
  sandboxRequested: z.boolean().default(false),
  launched: z.boolean(),
  checkpointed: z.boolean(),
  release: z
    .strictObject({
      intent: z.enum(CLOUD_RUN_RELEASE_INTENTS),
      saved: z.boolean(),
      cancelSent: z.boolean(),
      // Absent from a release saved before part 8: nothing was kept then.
      kept: z.boolean().default(false),
      incarnationEnded: z.boolean(),
      sandboxDeleted: z.boolean(),
      failReason: z.string().max(64).nullable(),
      // Absent from a release saved before CAN-6869 said why a refusal
      // ended the run.
      failMessage: z
        .string()
        .max(CLOUD_RUN_FAIL_MESSAGE_MAX)
        .nullable()
        .default(null),
      reported: z.enum(['completed', 'failed', 'cancelled']).nullable(),
    })
    .nullable(),
  hostLossResumes: z.number().int().nonnegative(),
  providerResumes: z.number().int().nonnegative(),
  providerResumedAt: isoDate.nullable(),
  abandoned: z.number().int().nonnegative(),
  retry: z
    .strictObject({
      action: z.enum(ACTION_KINDS),
      attempts: z.number().int().positive(),
      dueAt: isoDate,
    })
    .nullable(),
  leaseRenewAt: isoDate.nullable(),
  leaseRenewFailures: z.number().int().nonnegative().default(0),
  leaseExpiresAt: isoDate.nullable().default(null),
  waitingSince: isoDate.nullable(),
  idleSince: isoDate.nullable().default(null),
  waitParked: z.boolean().default(false),
  parkRetry: z.boolean().default(false),
  parkedWaitKeys: z
    .array(z.string().max(128))
    .max(CLOUD_RUN_PARKED_WAIT_KEYS_MAX)
    .default([]),
  // The run's sandbox time and budget floor (CAN-6881); absent before them.
  sandboxMs: z.number().nonnegative().default(0),
  // Undefined only in a record saved before it: see claimOf.
  sandboxSince: isoDate.nullable().optional(),
  budgetFloor: z
    .strictObject({
      spentCredits: z.number().nonnegative(),
      sandboxMs: z.number().nonnegative(),
    })
    .nullable()
    .default(null),
  budgetPaused: z.boolean().default(false),
  sessionCeilingCredits: z.number().nonnegative().nullable().default(null),
  lastError: z.string().max(512).nullable(),
});

type SupervisionStateJson = z.input<typeof SupervisionStateSchema>;

function stateOf(supervision: CloudRunSupervision): SupervisionStateJson {
  return {
    placement: supervision.placement,
    sandboxRetried: supervision.sandboxRetried,
    sandboxRequested: supervision.sandboxRequested,
    launched: supervision.launched,
    checkpointed: supervision.checkpointed,
    release: supervision.release,
    hostLossResumes: supervision.hostLossResumes,
    providerResumes: supervision.providerResumes,
    providerResumedAt: supervision.providerResumedAt?.toISOString() ?? null,
    abandoned: supervision.abandoned,
    retry:
      supervision.retry === null
        ? null
        : {
            ...supervision.retry,
            dueAt: supervision.retry.dueAt.toISOString(),
          },
    leaseRenewAt: supervision.leaseRenewAt?.toISOString() ?? null,
    leaseRenewFailures: supervision.leaseRenewFailures,
    leaseExpiresAt: supervision.leaseExpiresAt?.toISOString() ?? null,
    waitingSince: supervision.waitingSince?.toISOString() ?? null,
    idleSince: supervision.idleSince?.toISOString() ?? null,
    waitParked: supervision.waitParked ?? false,
    parkRetry: supervision.parkRetry ?? false,
    parkedWaitKeys: [...(supervision.parkedWaitKeys ?? [])],
    sandboxMs: supervision.sandboxMs ?? 0,
    sandboxSince: supervision.sandboxSince?.toISOString() ?? null,
    budgetFloor: supervision.budgetFloor ?? null,
    budgetPaused: supervision.budgetPaused ?? false,
    sessionCeilingCredits: supervision.sessionCeilingCredits ?? null,
    lastError: supervision.lastError,
  };
}

/** A claimed row as the claim query returns it. */
const ClaimedRowSchema = z.object({
  id: z.number().int(),
  operation_external_id: z.string(),
  phase: z.string().transform((value, context) => {
    const phase = CLOUD_RUN_SUPERVISION_PHASES.find(
      (candidate) => PHASE_TO_ROW[candidate] === value,
    );
    if (phase === undefined) {
      context.addIssue({ code: 'custom', message: `Unknown phase ${value}.` });
      return z.NEVER;
    }
    return phase;
  }),
  incarnation: z.number().int().nonnegative(),
  incarnation_id: z.string().nullable(),
  sandbox_id: z.string().nullable(),
  process_id: z.string().nullable(),
  state: SupervisionStateSchema,
  wake_at: z.date(),
  version: z.number().int().positive(),
  claim_token: z.string(),
});

function claimOf(
  row: z.output<typeof ClaimedRowSchema>,
  claimedAt: Date,
): CloudRunSupervisionClaim {
  const { sandboxSince, ...state } = row.state;
  return {
    key: row.id,
    version: row.version,
    token: row.claim_token,
    supervision: {
      operationId: row.operation_external_id,
      phase: row.phase,
      incarnation: row.incarnation,
      incarnationId: row.incarnation_id,
      sandboxId: row.sandbox_id,
      processId: row.process_id,
      wakeAt: row.wake_at,
      ...state,
      // A record saved before sandbox time was kept (CAN-6881) has a
      // sandbox whose create it never timed: its time counts from the
      // first claim that reads it, so the hours cap holds that sandbox too.
      sandboxSince:
        sandboxSince !== undefined
          ? sandboxSince
          : row.sandbox_id !== null
            ? claimedAt
            : null,
    },
  };
}

/**
 * Wakes a run's supervision now, as a cancel or a resume request recorded
 * on the run does, so a paused run does not wait for its timer. The wake
 * bumps the record's version, so a worker that read the record before it
 * keeps the earlier timer when it saves.
 */
export async function wakeCloudRunSupervision(
  operationId: string,
  now: Date = new Date(),
): Promise<void> {
  await prisma.$executeRaw(Prisma.sql`
    UPDATE "web_core_run_supervisions" AS s
    SET "wake_at" = ${now}, "version" = s."version" + 1,
        "updated_at" = ${now}
    FROM "web_core_operations" AS o
    WHERE o."id" = s."operation_id"
      AND o."external_id" = ${operationId}::uuid
      AND s."phase" <> 'ENDED'::"WebCoreRunSupervisionPhase"
  `);
}

/** A resume asked for a paused run with no sandbox (CAN-6619 part 5). */
export const CloudRunResumeRequestSchema = z.strictObject({
  requestId: z.string().min(1).max(512),
  /** Who asked: a replay is matched on the caller and the request id. */
  callerId: z.string().min(1).max(512).optional(),
  pauseResponses: z
    .array(WorkerPipelinePauseResponseSchema)
    .min(1)
    .max(256)
    .optional(),
  statusReasonIds: z.array(z.string().min(1)).min(1).max(256).optional(),
  /** Who asked, as the control named it; a person when absent. */
  initiationSource: z.enum(WORKER_PIPELINE_CONTROL_SOURCES).optional(),
  persistInitiationSource: z.boolean().optional(),
});
export type CloudRunResumeRequest = z.output<
  typeof CloudRunResumeRequestSchema
>;

/**
 * Keeps a person's resume of a paused run that has no sandbox, and wakes
 * its supervision so a new incarnation resumes it with these answers.
 * Answers false when the run's supervision is not paused (it has a sandbox,
 * or none was started), so the caller refuses it as before.
 */
export async function requestCloudRunResume(
  operationId: string,
  request: CloudRunResumeRequest,
  now: Date = new Date(),
): Promise<boolean> {
  const parsed = CloudRunResumeRequestSchema.parse(request);
  const callerId = parsed.callerId ?? null;
  // One statement: a replay of this caller's resume (still pending, or
  // already used) is answered again without rewriting it, whatever the run
  // has done since; a new one is kept only for a paused run with none.
  const pendingReplay = Prisma.sql`(s."resume_request" ->> 'requestId' = ${parsed.requestId}
      AND s."resume_request" ->> 'callerId' IS NOT DISTINCT FROM ${callerId})`;
  const consumedReplay = Prisma.sql`(s."resume_consumed" ->> 'requestId' = ${parsed.requestId}
      AND s."resume_consumed" ->> 'callerId' IS NOT DISTINCT FROM ${callerId})`;
  const updated = await prisma.$executeRaw(Prisma.sql`
    UPDATE "web_core_run_supervisions" AS s
    SET "resume_request" = CASE WHEN ${pendingReplay} OR ${consumedReplay}
                                THEN s."resume_request"
                                ELSE ${JSON.stringify(parsed)}::jsonb END,
        "wake_at" = CASE WHEN ${pendingReplay} OR ${consumedReplay}
                         THEN s."wake_at" ELSE ${now} END,
        "version" = s."version" + 1, "updated_at" = ${now}
    FROM "web_core_operations" AS o
    WHERE o."id" = s."operation_id"
      AND o."external_id" = ${operationId}::uuid
      AND (${pendingReplay} OR ${consumedReplay}
           OR (s."phase" = 'PAUSED'::"WebCoreRunSupervisionPhase"
               AND s."resume_request" IS NULL))
  `);
  return updated > 0;
}

/**
 * Whether this caller's resume with this id was already kept for the run,
 * still pending or already used: a retry is answered as the first was,
 * whatever the run has done since.
 */
export async function cloudRunResumeReplayed(
  operationId: string,
  requestId: string,
  callerId: string | null,
): Promise<boolean> {
  const rows: unknown = await prisma.$queryRaw(Prisma.sql`
    SELECT 1 AS "found"
    FROM "web_core_run_supervisions" AS s
    JOIN "web_core_operations" AS o ON o."id" = s."operation_id"
    WHERE o."external_id" = ${operationId}::uuid
      AND ((s."resume_request" ->> 'requestId' = ${requestId}
            AND s."resume_request" ->> 'callerId' IS NOT DISTINCT FROM ${callerId})
        OR (s."resume_consumed" ->> 'requestId' = ${requestId}
            AND s."resume_consumed" ->> 'callerId' IS NOT DISTINCT FROM ${callerId}))
  `);
  return z.array(z.unknown()).parse(rows).length > 0;
}

/** The resume waiting for the run, or null. */
export async function pendingCloudRunResume(
  operationId: string,
): Promise<CloudRunResumeRequest | null> {
  const rows: unknown = await prisma.$queryRaw(Prisma.sql`
    SELECT s."resume_request" AS "request"
    FROM "web_core_run_supervisions" AS s
    JOIN "web_core_operations" AS o ON o."id" = s."operation_id"
    WHERE o."external_id" = ${operationId}::uuid
  `);
  const row = z.array(z.object({ request: z.unknown() })).parse(rows)[0];
  const request = CloudRunResumeRequestSchema.safeParse(row?.request);
  return request.success ? request.data : null;
}

/**
 * The answers of the last person's resume that landed, with the checkpoint
 * it resumed from (CAN-6673). While that checkpoint is the run's latest, a
 * resume from it after a host loss finds the same pauses pending, so it
 * sends these answers again instead of asking the person twice.
 */
export const CloudRunCarriedAnswersSchema = z.object({
  pauseResponses: z.array(WorkerPipelinePauseResponseSchema).min(1).max(256),
  checkpointId: z.string().min(1),
});
export type CloudRunCarriedAnswers = z.output<
  typeof CloudRunCarriedAnswersSchema
>;

/** The answers a landed resume carries for its checkpoint, or null. */
export async function carriedCloudRunResumeAnswers(
  operationId: string,
): Promise<CloudRunCarriedAnswers | null> {
  const rows: unknown = await prisma.$queryRaw(Prisma.sql`
    SELECT s."resume_consumed" AS "consumed"
    FROM "web_core_run_supervisions" AS s
    JOIN "web_core_operations" AS o ON o."id" = s."operation_id"
    WHERE o."external_id" = ${operationId}::uuid
  `);
  const row = z.array(z.object({ consumed: z.unknown() })).parse(rows)[0];
  const carried = CloudRunCarriedAnswersSchema.safeParse(row?.consumed);
  return carried.success ? carried.data : null;
}

export const PRISMA_CLOUD_RUN_SUPERVISION_STORE: CloudRunSupervisionStore = {
  async adopt(now) {
    const initial = stateOf(newCloudRunSupervision('', now));
    return prisma.$executeRaw(Prisma.sql`
      INSERT INTO "web_core_run_supervisions"
        ("operation_id", "phase", "incarnation", "state", "wake_at",
         "version", "created_at", "updated_at")
      SELECT o."id", 'PENDING'::"WebCoreRunSupervisionPhase", 0,
             ${JSON.stringify(initial)}::jsonb, ${now}, 1, ${now}, ${now}
      FROM "web_core_operations" AS o
      JOIN "web_core_admission_queue_entries" AS a ON a."operation_id" = o."id"
      WHERE o."kind" = ${WEB_CORE_PIPELINE_RUN_KIND}
        AND a."state" = 'ADMITTED'::"WebCoreAdmissionState"
        AND o."status" IN (
          'QUEUED'::"WebCoreOperationStatus",
          'RUNNING'::"WebCoreOperationStatus",
          'PAUSED'::"WebCoreOperationStatus"
        )
        AND NOT EXISTS (
          SELECT 1 FROM "web_core_run_supervisions" AS s
          WHERE s."operation_id" = o."id"
        )
      ON CONFLICT ("operation_id") DO NOTHING
    `);
  },

  async claim({ workerId, limit, ttlMs, now, skip = [] }) {
    const until = new Date(now.getTime() + ttlMs);
    // The worker's own rows are claimed again, held or not, except those it
    // steps now: they would only fill the limit.
    const stepping = [...skip];
    const rows: unknown = await prisma.$queryRaw(Prisma.sql`
      WITH due AS (
        SELECT "id" FROM "web_core_run_supervisions"
        WHERE "phase" <> 'ENDED'::"WebCoreRunSupervisionPhase"
          AND "wake_at" <= ${now}
          AND ("locked_until" IS NULL OR "locked_until" < ${now}
               OR "locked_by" = ${workerId})
          AND NOT ("id" = ANY(${stepping}::int[]))
        ORDER BY "wake_at"
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "web_core_run_supervisions" AS s
      SET "locked_by" = ${workerId}, "locked_until" = ${until},
          "claim_token" = gen_random_uuid(), "updated_at" = ${now}
      FROM due, "web_core_operations" AS o
      WHERE s."id" = due."id" AND o."id" = s."operation_id"
      RETURNING s."id", o."external_id"::text AS "operation_external_id",
                s."phase"::text AS "phase", s."incarnation",
                s."incarnation_id", s."sandbox_id", s."process_id",
                s."state", s."wake_at", s."version",
                s."claim_token"::text AS "claim_token"
    `);
    return z
      .array(ClaimedRowSchema)
      .parse(rows)
      .map((row) => claimOf(row, now));
  },

  async save({ workerId, claim, supervision, ttlMs, now }) {
    // Lands while this worker holds the claim, so what an action did (a
    // sandbox it created) is never lost to a wake. A wake that landed since
    // the claim was read moved the version: the earlier timer wins.
    // A person's resume is kept until the run it resumed is saved running,
    // or the run ended: a launch replayed before then sends it again.
    const resumed =
      supervision.phase === 'running' || supervision.phase === 'ended';
    // A resume whose launch gave up (the run is parked paused again) is
    // spent too: the run waits for a new one instead of trying it again.
    const parked = supervision.phase === 'paused';
    const rows: unknown = await prisma.$queryRaw(Prisma.sql`
      UPDATE "web_core_run_supervisions"
      SET "phase" = ${PHASE_TO_ROW[supervision.phase]}::"WebCoreRunSupervisionPhase",
          "resume_request" = CASE
            WHEN ${resumed} THEN NULL
            WHEN ${parked} AND "phase" <> 'PAUSED'::"WebCoreRunSupervisionPhase"
              THEN NULL
            ELSE "resume_request" END,
          -- What a cleared request was, so its replays are answered again.
          -- A resume that landed keeps its answers with the checkpoint it
          -- resumed from (CAN-6673): until the run stores a newer one, a
          -- host loss resumes from that checkpoint, where they are pending
          -- again.
          "resume_consumed" = CASE
            WHEN "resume_request" IS NOT NULL AND (${resumed} OR (${parked}
              AND "phase" <> 'PAUSED'::"WebCoreRunSupervisionPhase"))
              THEN jsonb_build_object(
                'requestId', "resume_request" ->> 'requestId',
                'callerId', "resume_request" ->> 'callerId')
                || CASE
                  WHEN ${resumed} AND "resume_request" ? 'pauseResponses'
                    THEN jsonb_build_object(
                      'pauseResponses', "resume_request" -> 'pauseResponses',
                      'checkpointId', (
                        SELECT c."external_id"::text
                        FROM "web_core_execution_checkpoints" AS c
                        WHERE c."operation_id" = "web_core_run_supervisions"."operation_id"
                        ORDER BY c."event_sequence" DESC, c."created_at" DESC,
                                 c."id" DESC
                        LIMIT 1))
                  ELSE '{}'::jsonb END
            ELSE "resume_consumed" END,
          "incarnation" = ${supervision.incarnation},
          "incarnation_id" = ${supervision.incarnationId},
          "sandbox_id" = ${supervision.sandboxId},
          "process_id" = ${supervision.processId},
          "state" = ${JSON.stringify(stateOf(supervision))}::jsonb,
          "wake_at" = CASE WHEN "version" = ${claim.version}
                           THEN ${supervision.wakeAt}
                           ELSE LEAST(${supervision.wakeAt}, "wake_at") END,
          "version" = "version" + 1,
          "locked_until" = ${new Date(now.getTime() + ttlMs)},
          "updated_at" = ${now}
      WHERE "id" = ${claim.key} AND "locked_by" = ${workerId}
        AND "claim_token" = ${claim.token}::uuid
      RETURNING "version", "wake_at"
    `);
    const row = z
      .array(z.object({ version: z.number().int(), wake_at: z.date() }))
      .parse(rows)[0];
    return row === undefined
      ? null
      : {
          key: claim.key,
          supervision: { ...supervision, wakeAt: row.wake_at },
          version: row.version,
          token: claim.token,
        };
  },

  async extend({ workerId, key, token, ttlMs, now }) {
    const { count } = await prisma.webCoreRunSupervision.updateMany({
      where: { id: key, lockedBy: workerId, claimToken: token },
      data: { lockedUntil: new Date(now.getTime() + ttlMs), updatedAt: now },
    });
    return count > 0;
  },

  async extendHeld({ workerId, ttlMs, now }) {
    const { count } = await prisma.webCoreRunSupervision.updateMany({
      where: { lockedBy: workerId, lockedUntil: { not: null } },
      data: { lockedUntil: new Date(now.getTime() + ttlMs), updatedAt: now },
    });
    return count;
  },

  async release({ workerId, key, token }) {
    await prisma.webCoreRunSupervision.updateMany({
      where: { id: key, lockedBy: workerId, claimToken: token },
      data: { lockedBy: null, lockedUntil: null, claimToken: null },
    });
  },
};

/** Unclaimed runs due longer than this count as overdue (CAN-6918). */
export const CLOUD_RUN_SUPERVISION_OVERDUE_MS = 60_000;

const CensusPhaseRowSchema = z.object({
  phase: z.string(),
  runs: z.number().int(),
  claimed: z.number().int(),
  overdue: z.number().int(),
  max_due_lag_ms: z.number(),
  oldest_ms: z.number(),
});

const CensusQueueRowSchema = z.object({
  queued_runs: z.number().int(),
  oldest_queued_ms: z.number(),
  unsupervised_runs: z.number().int(),
});

/**
 * What the supervision table holds across every worker, for the census the
 * supervisor writes each minute (CAN-6918): each live phase's runs, the
 * claimed ones, the unclaimed ones overdue and the longest overdue, the
 * oldest; and the cloud runs waiting for admission or admitted without a
 * supervision yet.
 */
export async function readCloudRunSupervisionCensus(
  now: Date,
): Promise<CloudRunSupervisionCensus> {
  const overdueBefore = new Date(
    now.getTime() - CLOUD_RUN_SUPERVISION_OVERDUE_MS,
  );
  const phaseRows: unknown = await prisma.$queryRaw(Prisma.sql`
    SELECT s."phase"::text AS "phase",
      count(*)::int AS "runs",
      count(*) FILTER (WHERE s."locked_until" >= ${now})::int AS "claimed",
      count(*) FILTER (
        WHERE s."wake_at" <= ${overdueBefore}
          AND (s."locked_until" IS NULL OR s."locked_until" < ${now})
      )::int AS "overdue",
      COALESCE(max(EXTRACT(EPOCH FROM (${now}::timestamp - s."wake_at")) * 1000)
        FILTER (
          WHERE s."wake_at" <= ${now}
            AND (s."locked_until" IS NULL OR s."locked_until" < ${now})
        ), 0)::float8 AS "max_due_lag_ms",
      COALESCE(max(EXTRACT(EPOCH FROM (${now}::timestamp - s."created_at")) * 1000), 0)::float8
        AS "oldest_ms"
    FROM "web_core_run_supervisions" AS s
    WHERE s."phase" <> 'ENDED'::"WebCoreRunSupervisionPhase"
    GROUP BY s."phase"
  `);
  const queueRows: unknown = await prisma.$queryRaw(Prisma.sql`
    SELECT
      count(*) FILTER (WHERE a."state" = 'WAITING'::"WebCoreAdmissionState")::int
        AS "queued_runs",
      COALESCE(max(EXTRACT(EPOCH FROM (${now}::timestamp - a."enqueued_at")) * 1000)
        FILTER (WHERE a."state" = 'WAITING'::"WebCoreAdmissionState"), 0)::float8
        AS "oldest_queued_ms",
      count(*) FILTER (
        WHERE a."state" = 'ADMITTED'::"WebCoreAdmissionState"
          AND o."status" IN (
            'QUEUED'::"WebCoreOperationStatus",
            'RUNNING'::"WebCoreOperationStatus",
            'PAUSED'::"WebCoreOperationStatus"
          )
          AND NOT EXISTS (
            SELECT 1 FROM "web_core_run_supervisions" AS s
            WHERE s."operation_id" = o."id"
          )
      )::int AS "unsupervised_runs"
    FROM "web_core_admission_queue_entries" AS a
    JOIN "web_core_operations" AS o ON o."id" = a."operation_id"
    WHERE o."kind" = ${WEB_CORE_PIPELINE_RUN_KIND}
      AND a."state" <> 'RELEASED'::"WebCoreAdmissionState"
  `);
  const phases = z
    .array(CensusPhaseRowSchema)
    .parse(phaseRows)
    .flatMap((row) => {
      const phase = CLOUD_RUN_SUPERVISION_PHASES.find(
        (candidate) => PHASE_TO_ROW[candidate] === row.phase,
      );
      return phase === undefined
        ? []
        : [
            {
              phase,
              runs: row.runs,
              claimed: row.claimed,
              overdue: row.overdue,
              maxDueLagMs: Math.max(0, Math.round(row.max_due_lag_ms)),
              oldestMs: Math.max(0, Math.round(row.oldest_ms)),
            },
          ];
    });
  const queue = z.array(CensusQueueRowSchema).parse(queueRows)[0];
  return {
    phases,
    queuedRuns: queue?.queued_runs ?? 0,
    oldestQueuedMs: Math.max(0, Math.round(queue?.oldest_queued_ms ?? 0)),
    unsupervisedRuns: queue?.unsupervised_runs ?? 0,
  };
}
