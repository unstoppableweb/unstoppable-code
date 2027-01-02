import { safeErrorMeta } from '@canopy/backend-logging';
import { closeLaunchDarklyServerClient } from '@/lib/feature-flags/server';
import {
  createWorkerShutdown,
  installWorkerProcessHandlers,
  readDurationMs,
} from './shutdown';
import { isMemoryCancellation } from '@/lib/memory/cancellation';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { writeFile } from 'node:fs/promises';
import {
  MEMORY_CONSTANTS,
  type Episode,
  type EntityLinkStats,
  type FactRow,
  type IngestResult,
} from '@canopy/memory-engine';
import { Client, type QueryResult, type QueryResultRow } from 'pg';
import { isOrganizationMemoryEnabled } from '@/lib/feature-flags/organization-memory';
import { loggerFor, type WebLogger } from '@/lib/logger';
import type {
  AutoCalibrationApplyResult,
  InjectionJudgingAndCalibrationResult,
  OrganizationCalibrationRecommendation,
} from '@/lib/memory/auto-calibration';
import {
  isMemoryAutoCalibrationEnabled,
  isMemoryIngestPaused,
  isMemoryUsefulnessJudgeEnabled,
} from '@/lib/memory/config';
import { FEEDBACK_NEGATIVE_REJECTED_SLICE } from '@/lib/memory/eval-slices';
import type {
  MineNegativeEvalPairsResult,
  SyncFeedbackEvalPairsResult,
} from '@/lib/memory/feedback-eval';
import { messageOf } from '@/lib/memory/log-safe';
import { GatewayHttpError } from '@/lib/ai-gateway/gateway';
import type { MineNearMissEvalPairsResult } from '@/lib/memory/nearmiss-eval';
import type { UsefulnessJudgingResult } from '@/lib/memory/usefulness-judge';
import {
  decryptTelemetryBody,
  type TelemetryEnv,
} from '@/lib/telemetry/secret-encryption';
import { loadTurnBodies } from '@/lib/telemetry/transcript-body-store';

const logger = loggerFor('memory-worker');
const HEARTBEAT_FILE = '/tmp/heartbeat';
const SWEEP_INITIAL_DELAY_MS = 5 * 60_000;
const SWEEP_INTERVAL_MS = 24 * 60 * 60_000;
const MINING_INITIAL_DELAY_MS = 10 * 60_000;
export const MINING_INTERVAL_MS = 6 * 60 * 60_000;
const MINING_RECENT_SIGNAL_DAYS = 7;
const AUTO_CALIBRATION_INITIAL_DELAY_MS = 15 * 60_000;
export const AUTO_CALIBRATION_INTERVAL_MS = 6 * 60 * 60_000;
const AUTO_CALIBRATION_RECENT_SIGNAL_DAYS = 1;
const USEFULNESS_INITIAL_DELAY_MS = 20 * 60_000;
export const USEFULNESS_INTERVAL_MS = 6 * 60 * 60_000;
const USEFULNESS_RECENT_SIGNAL_DAYS = 1;
const MEMORY_SYNC_RETENTION_INITIAL_DELAY_MS = 25 * 60_000;
export const MEMORY_SYNC_RETENTION_INTERVAL_MS = 24 * 60 * 60_000;
const MEMORY_SYNC_ORIGIN_POLICY_INITIAL_DELAY_MS = 30 * 60_000;
export const MEMORY_SYNC_ORIGIN_POLICY_INTERVAL_MS = 60 * 60_000;
const MEMORY_SYNC_CONSOLIDATION_INITIAL_DELAY_MS = 35 * 60_000;
export const MEMORY_SYNC_CONSOLIDATION_INTERVAL_MS = 10 * 60_000;
const LOCK_RETRY_MS = 60_000;
const DISABLED_ORG_RETRY_MS = 5 * 60_000;
const EPISODE_TURN_LIMIT = 200;
const BACKFILL_DRAIN_POLL_MS = 1_000;

export interface MemoryJob extends QueryResultRow {
  id: string;
  organization_id: number;
  worktree_id: number;
  episode_discriminator: string;
  status: string;
  attempts: number;
  not_before: Date;
  locked_by: string | null;
  locked_at: Date | null;
  last_heartbeat_at: Date | null;
  last_error: string | null;
}

interface EpisodeTurnRow extends QueryResultRow {
  id: number;
  external_id: string;
  encrypted_body: string | null;
  body_archive_key: string | null;
  body_archived_at: Date | null;
  body_plaintext_bytes: number | null;
  key_version: string | null;
  summary: string | null;
  owner_type: string;
  owner_user_id: number | null;
  owner_organization_team_id: number | null;
  owner_organization_id: number | null;
  created_by_user_id: number;
  created_at: Date;
  started_at: Date;
  completed_at: Date | null;
  branch_name: string | null;
  client_repo_id: string | null;
}

export interface IngestEngine {
  ingestEpisode(
    episode: Episode,
    options?: { signal?: AbortSignal },
  ): Promise<IngestResult>;
}

export interface EntityBackfillEngine {
  backfillEntities(
    organizationId: number,
    facts: FactRow[],
    options?: { signal?: AbortSignal },
  ): Promise<EntityLinkStats>;
}

export interface EntityBackfillStore {
  streamFactsWithoutEntities(
    organizationId: number,
    batchSize: number,
  ): AsyncIterable<FactRow[]>;
}

export interface EntityBackfillProgress extends EntityLinkStats {
  organizations: number;
  facts: number;
  batches: number;
}

export interface BackfillEpisode extends QueryResultRow {
  organization_id: number;
  worktree_id: number;
  episode_discriminator: string;
  first_at: Date;
}

export interface BackfillProgress {
  episodesEnqueued: number;
  done: number;
  dead: number;
  pendingOrRunning: number;
  factsCommitted: Record<string, number>;
  committed: IngestResult['committed'];
  episodesProcessed: number;
  triagedIn: number;
  triagePassRate: number;
  tokens: IngestResult['tokens'];
  estimatedCostUsd: null;
  wallClockMs: number;
}

export interface WorkerDependencies {
  signal?: AbortSignal;
  control: Client;
  engine: IngestEngine;
  env?: TelemetryEnv;
  logger?: WebLogger;
  workerId?: string;
  now?: () => Date;
}

export function retryDelayMs(attempts: number): number {
  return Math.min(2 ** attempts, 32) * 60_000;
}

export function assertWorkerEnv(
  env: Record<string, string | undefined> = process.env,
): void {
  const missing: string[] = [];
  if (!env.DATABASE_URL) missing.push('DATABASE_URL');
  if (!env.MEMORY_AI_GATEWAY_API_KEY) {
    missing.push('MEMORY_AI_GATEWAY_API_KEY');
  }
  if (
    !Object.keys(env).some(
      (key) => /^SECRET_ENCRYPTION_KEY_V\d+$/.test(key) && env[key],
    )
  ) {
    missing.push('SECRET_ENCRYPTION_KEY_V*');
  }
  if (missing.length > 0) {
    throw new Error(
      `Memory worker missing required environment: ${missing.join(', ')}`,
    );
  }
}

export async function reclaimStaleJobs(
  control: Client,
  log: WebLogger = logger,
): Promise<number> {
  const result = await control.query<MemoryJob>(
    `UPDATE memory_ingest_jobs
     SET status = CASE WHEN attempts + 1 >= $1 THEN 'DEAD'::"MemoryIngestJobStatus" ELSE 'PENDING'::"MemoryIngestJobStatus" END,
         attempts = attempts + 1,
         last_error = COALESCE(last_error,'') || ' [reclaimed stale RUNNING]',
         locked_by = NULL, locked_at = NULL, last_heartbeat_at = NULL
     WHERE status = 'RUNNING'
       AND last_heartbeat_at < now() - ($2 * interval '1 millisecond')
     RETURNING *`,
    [MEMORY_CONSTANTS.MAX_JOB_ATTEMPTS, MEMORY_CONSTANTS.STALE_RUNNING_MS],
  );
  for (const job of result.rows) {
    log.info('memory.job.reclaimed', jobMeta(job));
    if (job.status === 'DEAD') log.error('memory.job.dead', jobMeta(job));
  }
  return result.rowCount ?? 0;
}

export async function claimOne(
  control: Client,
  workerId: string,
  organizationIds?: number[],
): Promise<MemoryJob | null> {
  const params: (string | number[])[] = [workerId];
  let orgFilter = '';
  if (organizationIds !== undefined) {
    params.push(organizationIds);
    orgFilter = ` AND organization_id = ANY($${params.length}::int[])`;
  }
  const result = await control.query<MemoryJob>(
    `UPDATE memory_ingest_jobs SET status='RUNNING', locked_by=$1, locked_at=now(), last_heartbeat_at=now()
     WHERE id = (
       SELECT id FROM memory_ingest_jobs
       WHERE status='PENDING' AND not_before < now()${orgFilter}
       ORDER BY not_before ASC, id ASC LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING *`,
    params,
  );
  return result.rows[0] ?? null;
}

export async function assembleEpisode(
  control: Client,
  job: MemoryJob,
  env: TelemetryEnv = process.env,
  log: WebLogger = logger,
): Promise<Episode> {
  const result = await control.query<EpisodeTurnRow>(
    `SELECT episode.* FROM (
       SELECT t.id, t.external_id, t.encrypted_body, t.key_version, t.summary,
              t.body_archive_key, t.body_archived_at, t.body_plaintext_bytes,
              t.owner_type, t.owner_user_id, t.owner_organization_team_id,
              t.owner_organization_id, t.created_by_user_id, t.created_at,
              t.started_at, t.completed_at, w.branch_name, t.client_repo_id
       FROM transcript_turns t
       JOIN worktrees w ON w.id = t.worktree_id
       WHERE t.owner_type = 'ORGANIZATION'
         AND t.memory_excluded = false
         AND t.owner_organization_id = $1
         AND t.event_type IN ('WORKTREE_CHAT', 'WORKTREE_PLAN_CHAT')
         AND COALESCE(t.client_chat_id, t.external_id::text) = $2
         AND t.worktree_id = $3
         AND NOT EXISTS (
           SELECT 1 FROM telemetry_workspace_tracked_bindings binding
           JOIN tracked_workspaces project ON project.id = binding.tracked_workspace_id
           WHERE binding.workspace_id = w.workspace_id
             AND project.private_memory = true
         )
         -- Memory participation is enforced per turn so mixed sessions retain
         -- participating members without citing excluded users in provenance.
         AND NOT EXISTS (
           SELECT 1 FROM organization_users ou
           WHERE ou.organization_id = t.owner_organization_id
             AND ou.user_id = t.created_by_user_id
             AND ou.memory_excluded = true
         )
       ORDER BY COALESCE(t.completed_at, t.started_at, t.created_at) DESC
       LIMIT ${EPISODE_TURN_LIMIT}
     ) episode
     ORDER BY COALESCE(episode.completed_at, episode.started_at, episode.created_at) ASC`,
    [job.organization_id, job.episode_discriminator, job.worktree_id],
  );

  const loadedTurns = await loadTurnBodies(
    result.rows.map((turn) => ({
      ...turn,
      externalId: turn.external_id,
      encryptedBody: turn.encrypted_body,
      bodyArchiveKey: turn.body_archive_key,
    })),
    env,
  );
  const turns = loadedTurns.map((turn) => {
    let bodyText: string | null = null;
    if (turn.encryptedBody !== null && turn.key_version !== null) {
      try {
        bodyText = decryptTelemetryBody(
          turn.encryptedBody,
          turn.key_version,
          {
            externalId: turn.external_id,
            ownerType: turn.owner_type,
            ownerUserId: turn.owner_user_id,
            ownerOrganizationTeamId: turn.owner_organization_team_id,
            ownerOrganizationId: turn.owner_organization_id,
          },
          env,
        );
      } catch (error) {
        log.warn('Memory transcript body decryption failed; using summary', {
          orgId: job.organization_id,
          jobId: job.id,
          transcriptTurnId: turn.id,
          error: messageOf(error),
        });
      }
    }
    return {
      transcriptTurnId: String(turn.id),
      actorUserId: turn.created_by_user_id,
      referenceTime: turn.completed_at ?? turn.started_at ?? turn.created_at,
      summaryText: turn.summary,
      bodyText,
    };
  });

  return {
    organizationId: job.organization_id,
    worktreeId: String(job.worktree_id),
    episodeDiscriminator: job.episode_discriminator,
    worktreeName: result.rows[0]?.branch_name ?? null,
    repoName:
      result.rows.find((turn) => turn.client_repo_id !== null)
        ?.client_repo_id ?? null,
    turns,
  };
}

function jobMeta(job: MemoryJob): Record<string, unknown> {
  return {
    orgId: job.organization_id,
    jobId: job.id,
  };
}

export async function releaseJob(
  job: MemoryJob,
  control: Client,
  owner: string | null,
  log: WebLogger = logger,
): Promise<void> {
  const released = await control.query(
    `UPDATE memory_ingest_jobs SET status='PENDING', not_before=now(),
       locked_by=NULL, locked_at=NULL, last_heartbeat_at=NULL
     WHERE id=$1 AND status='RUNNING' AND locked_by=$2 RETURNING id`,
    [job.id, owner],
  );
  if (released.rows.length > 0)
    log.info('memory.job.released', {
      ...jobMeta(job),
      attempts: job.attempts,
    });
}

export async function processJob(
  job: MemoryJob,
  dependencies: WorkerDependencies,
): Promise<IngestResult | null> {
  const {
    control,
    engine,
    signal,
    env = process.env,
    logger: log = logger,
    now = () => new Date(),
  } = dependencies;
  const startedAt = Date.now();
  let acquired = false;
  let committed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const owner = dependencies.workerId ?? job.locked_by;
  try {
    signal?.throwIfAborted();
    const organization = await control.query<{ external_id: string }>(
      'SELECT external_id FROM organizations WHERE id=$1',
      [job.organization_id],
    );
    signal?.throwIfAborted();
    const organizationExternalId = organization.rows[0]?.external_id;
    const enabled =
      organizationExternalId !== undefined &&
      (await isOrganizationMemoryEnabled(organizationExternalId));
    signal?.throwIfAborted();
    if (!enabled) {
      await control.query(
        `UPDATE memory_ingest_jobs
       SET status='PENDING', not_before=now() + ($2 * interval '1 millisecond'),
           locked_by=NULL, locked_at=NULL, last_heartbeat_at=NULL
       WHERE id=$1`,
        [job.id, DISABLED_ORG_RETRY_MS],
      );
      log.info('memory.job.skipped_disabled_org', jobMeta(job));
      return null;
    }
    const lock = await control.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock(hashtext('memory_ingest_org_' || $1::text)) AS acquired",
      [job.organization_id],
    );
    acquired = lock.rows[0]?.acquired === true;
    signal?.throwIfAborted();
    if (!acquired) {
      await control.query(
        `UPDATE memory_ingest_jobs
       SET status='PENDING', not_before=now() + ($2 * interval '1 millisecond'),
           locked_by=NULL, locked_at=NULL, last_heartbeat_at=NULL
       WHERE id=$1`,
        [job.id, LOCK_RETRY_MS],
      );
      return null;
    }

    heartbeat = setInterval(() => {
      void control
        .query(
          "UPDATE memory_ingest_jobs SET last_heartbeat_at=now() WHERE id=$1 AND status='RUNNING' AND locked_by=$2",
          [job.id, owner],
        )
        .catch((error) =>
          log.error('Memory job heartbeat failed', {
            ...jobMeta(job),
            error: messageOf(error),
          }),
        );
    }, MEMORY_CONSTANTS.HEARTBEAT_MS);
    heartbeat.unref();

    const snapshot = await control.query<{ now: Date }>('SELECT now() AS now');
    const snapshotAt = snapshot.rows[0]?.now ?? now();
    signal?.throwIfAborted();
    const episode = await assembleEpisode(control, job, env, log);
    signal?.throwIfAborted();
    const result = await engine.ingestEpisode(
      episode,
      signal ? { signal } : undefined,
    );
    committed = true;
    await expireFullyExcludedFacts(control, job.organization_id);
    const assembledIds = episode.turns.map((turn) =>
      Number(turn.transcriptTurnId),
    );
    const fresh = await control.query<{
      has_new_time: boolean;
      has_unassembled: boolean;
    }>(
      `SELECT
         EXISTS (
           SELECT 1 FROM transcript_turns t
           JOIN worktrees w ON w.id = t.worktree_id
           WHERE t.owner_type = 'ORGANIZATION'
             AND t.memory_excluded = false
             AND t.owner_organization_id = $1
             AND t.event_type IN ('WORKTREE_CHAT', 'WORKTREE_PLAN_CHAT')
             AND COALESCE(t.client_chat_id, t.external_id::text) = $2
             AND t.worktree_id = $3
             AND t.created_at > $4
             AND NOT EXISTS (
               SELECT 1 FROM telemetry_workspace_tracked_bindings binding
               JOIN tracked_workspaces project ON project.id = binding.tracked_workspace_id
               WHERE binding.workspace_id = w.workspace_id
                 AND project.private_memory = true
             )
             -- Participation filter must match assembleEpisode: an excluded
             -- member's turn is deliberately never assembled, so it must not
             -- count as fresh work or the job would requeue forever.
             AND NOT EXISTS (
               SELECT 1 FROM organization_users ou
               WHERE ou.organization_id = t.owner_organization_id
                 AND ou.user_id = t.created_by_user_id
                 AND ou.memory_excluded = true
             )
         ) AS has_new_time,
         EXISTS (
           SELECT 1 FROM transcript_turns t
           JOIN worktrees w ON w.id = t.worktree_id
           WHERE t.owner_type = 'ORGANIZATION'
             AND t.memory_excluded = false
             AND t.owner_organization_id = $1
             AND t.event_type IN ('WORKTREE_CHAT', 'WORKTREE_PLAN_CHAT')
             AND COALESCE(t.client_chat_id, t.external_id::text) = $2
             AND t.worktree_id = $3
             AND NOT (t.id = ANY($5::bigint[]))
             AND NOT EXISTS (
               SELECT 1 FROM telemetry_workspace_tracked_bindings binding
               JOIN tracked_workspaces project ON project.id = binding.tracked_workspace_id
               WHERE binding.workspace_id = w.workspace_id
                 AND project.private_memory = true
             )
             AND NOT EXISTS (
               SELECT 1 FROM organization_users ou
               WHERE ou.organization_id = t.owner_organization_id
                 AND ou.user_id = t.created_by_user_id
                 AND ou.memory_excluded = true
             )
         ) AS has_unassembled`,
      [
        job.organization_id,
        job.episode_discriminator,
        job.worktree_id,
        snapshotAt,
        assembledIds,
      ],
    );
    const saturated = episode.turns.length >= EPISODE_TURN_LIMIT;
    const requeue =
      fresh.rows[0]?.has_new_time === true ||
      (!saturated && fresh.rows[0]?.has_unassembled === true);
    await control.query(
      `UPDATE memory_ingest_jobs
       SET status=$2::"MemoryIngestJobStatus",
           attempts=$3,
           not_before=$4,
           locked_by=NULL, locked_at=NULL, last_heartbeat_at=NULL,
           last_error=NULL
       WHERE id=$1`,
      [
        job.id,
        requeue ? 'PENDING' : 'DONE',
        requeue ? 0 : job.attempts,
        requeue
          ? new Date(now().getTime() + MEMORY_CONSTANTS.JOB_DEBOUNCE_MS)
          : job.not_before,
      ],
    );
    log.info(requeue ? 'memory.job.requeued' : 'memory.job.done', {
      ...jobMeta(job),
      counts: result.committed,
      candidates: result.candidates,
      tokens: result.tokens,
      durationMs: Date.now() - startedAt,
    });
    return result;
  } catch (error) {
    clearInterval(heartbeat);
    if (!committed && isMemoryCancellation(error, signal)) {
      await releaseJob(job, control, owner, log);
      return null;
    }
    const budgetExhausted =
      error instanceof GatewayHttpError && error.status === 402;
    const attempts = job.attempts + (budgetExhausted ? 0 : 1);
    const dead =
      !budgetExhausted && attempts >= MEMORY_CONSTANTS.MAX_JOB_ATTEMPTS;
    await control.query(
      `UPDATE memory_ingest_jobs
       SET attempts=$2,
           status=$3::"MemoryIngestJobStatus",
           not_before=$4,
           last_error=$5,
           locked_by=NULL, locked_at=NULL, last_heartbeat_at=NULL
       WHERE id=$1`,
      [
        job.id,
        attempts,
        dead ? 'DEAD' : 'PENDING',
        new Date(
          now().getTime() +
            (budgetExhausted ? 60 * 60_000 : retryDelayMs(attempts)),
        ),
        messageOf(error),
      ],
    );
    log[dead ? 'error' : 'warn'](
      budgetExhausted
        ? 'memory.job.deferred_budget'
        : dead
          ? 'memory.job.dead'
          : 'memory.job.failed',
      {
        ...jobMeta(job),
        attempts,
        durationMs: Date.now() - startedAt,
        ...safeErrorMeta(error),
      },
    );
    return null;
  } finally {
    clearInterval(heartbeat);
    if (acquired)
      await control.query(
        "SELECT pg_advisory_unlock(hashtext('memory_ingest_org_' || $1::text))",
        [job.organization_id],
      );
  }
}

export async function enabledOrganizationIds(
  control: Client,
): Promise<number[]> {
  const organizations = await control.query<{
    id: number;
    external_id: string;
  }>(
    'SELECT id, external_id FROM organizations WHERE personal_owner_user_id IS NULL AND deleted_at IS NULL',
  );
  const evaluations = await Promise.all(
    organizations.rows.map(async (organization) => ({
      id: organization.id,
      enabled: await isOrganizationMemoryEnabled(organization.external_id),
    })),
  );
  return evaluations
    .filter((organization) => organization.enabled)
    .map((organization) => organization.id);
}

export async function enumerateBackfillEpisodes(
  control: Client,
  organizationIds: number[],
): Promise<BackfillEpisode[]> {
  if (organizationIds.length === 0) return [];
  const result = await control.query<BackfillEpisode>(
    `SELECT t.owner_organization_id AS organization_id,
            t.worktree_id,
            COALESCE(t.client_chat_id, t.external_id::text) AS episode_discriminator,
            MIN(COALESCE(t.completed_at, t.started_at, t.created_at)) AS first_at
     FROM transcript_turns t
     JOIN worktrees w ON w.id = t.worktree_id
     WHERE t.owner_type = 'ORGANIZATION'
       AND t.memory_excluded = false
       AND t.owner_organization_id = ANY($1::int[])
       AND t.event_type IN ('WORKTREE_CHAT', 'WORKTREE_PLAN_CHAT')
       AND NOT EXISTS (
         SELECT 1 FROM telemetry_workspace_tracked_bindings binding
         JOIN tracked_workspaces project ON project.id = binding.tracked_workspace_id
         WHERE binding.workspace_id = w.workspace_id
           AND project.private_memory = true
       )
       AND NOT EXISTS (
         SELECT 1 FROM organization_users ou
         WHERE ou.organization_id = t.owner_organization_id
           AND ou.user_id = t.created_by_user_id
           AND ou.memory_excluded = true
       )
       AND NOT EXISTS (
         SELECT 1 FROM memory_ingest_jobs j
         WHERE j.organization_id = t.owner_organization_id
           AND j.worktree_id = t.worktree_id
           AND j.episode_discriminator = COALESCE(t.client_chat_id, t.external_id::text)
           -- Exclude DONE and DEAD alike: a DEAD job has exhausted its retry
           -- budget (a poison-pill episode), so re-enumerating it would let
           -- enqueueBackfillWindow's upsert reset it to PENDING/attempts=0 and
           -- silently hand it a fresh budget on every backfill re-run.
           AND j.status IN ('DONE', 'DEAD')
       )
     GROUP BY 1, 2, 3
     ORDER BY first_at ASC`,
    [organizationIds],
  );
  return result.rows;
}

export async function enqueueBackfillWindow(
  control: Client,
  episodes: BackfillEpisode[],
): Promise<number> {
  if (episodes.length === 0) return 0;
  const result = await control.query(
    `INSERT INTO memory_ingest_jobs
       (id, organization_id, worktree_id, episode_discriminator, status,
        attempts, not_before, created_at, updated_at)
     SELECT gen_random_uuid(), org_id, worktree_id, discriminator, 'PENDING', 0,
            now() - interval '1 second' + (ord * interval '1 millisecond'),
            now(), now()
     FROM unnest($1::int[], $2::int[], $3::text[])
       WITH ORDINALITY AS w(org_id, worktree_id, discriminator, ord)
     ON CONFLICT (organization_id, worktree_id, episode_discriminator)
     DO UPDATE SET status='PENDING', attempts=0, not_before=EXCLUDED.not_before,
                   locked_by=NULL, locked_at=NULL, last_heartbeat_at=NULL,
                   last_error=NULL, updated_at=now()
     WHERE memory_ingest_jobs.status NOT IN ('DONE', 'RUNNING', 'DEAD')`,
    [
      episodes.map((episode) => episode.organization_id),
      episodes.map((episode) => episode.worktree_id),
      episodes.map((episode) => episode.episode_discriminator),
    ],
  );
  return result.rowCount ?? 0;
}

async function drainableBackfillJobs(
  control: Client,
  organizationIds: number[],
): Promise<number> {
  const result = await control.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM memory_ingest_jobs
     WHERE organization_id = ANY($1::int[])
       AND ((status = 'RUNNING'
             AND last_heartbeat_at > now() - ($2 * interval '1 millisecond'))
            OR (status = 'PENDING' AND not_before < now()))`,
    [organizationIds, MEMORY_CONSTANTS.STALE_RUNNING_MS],
  );
  return Number(result.rows[0]?.count ?? 0);
}

async function waitForBackfillDrainPoll(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, BACKFILL_DRAIN_POLL_MS);
  });
}

async function readBackfillProgress(
  control: Client,
  startedAt: number,
  episodesEnqueued: number,
  results: IngestResult[],
  episodes: BackfillEpisode[],
): Promise<BackfillProgress> {
  const jobs = await control.query<{ status: string; count: string }>(
    `SELECT status::text, count(*)::text AS count FROM memory_ingest_jobs
     WHERE (organization_id, worktree_id, episode_discriminator) IN (
       SELECT * FROM unnest($1::int[], $2::int[], $3::text[])
     ) GROUP BY status`,
    [
      episodes.map((episode) => episode.organization_id),
      episodes.map((episode) => episode.worktree_id),
      episodes.map((episode) => episode.episode_discriminator),
    ],
  );
  const facts = await control.query<{
    evidence_type: string;
    count: string;
  }>(
    `SELECT f.evidence_type::text, count(DISTINCT f.id)::text AS count
     FROM memory_facts f
     JOIN memory_fact_sources s ON s.fact_id = f.id
     JOIN transcript_turns t ON t.id = s.transcript_turn_id
     WHERE f.expired_at IS NULL AND f.invalid_at IS NULL
       AND f.created_at >= $4
       AND (t.owner_organization_id, t.worktree_id,
            COALESCE(t.client_chat_id, t.external_id::text)) IN (
         SELECT * FROM unnest($1::int[], $2::int[], $3::text[])
       )
     GROUP BY f.evidence_type`,
    [
      episodes.map((episode) => episode.organization_id),
      episodes.map((episode) => episode.worktree_id),
      episodes.map((episode) => episode.episode_discriminator),
      new Date(startedAt),
    ],
  );
  const jobCounts = Object.fromEntries(
    jobs.rows.map((row) => [row.status, Number(row.count)]),
  );
  const committed = results.reduce<IngestResult['committed']>(
    (total, result) => ({
      new: total.new + result.committed.new,
      duplicate: total.duplicate + result.committed.duplicate,
      updated: total.updated + result.committed.updated,
      contradicted: total.contradicted + result.committed.contradicted,
    }),
    { new: 0, duplicate: 0, updated: 0, contradicted: 0 },
  );
  const tokens = results.reduce<IngestResult['tokens']>(
    (total, result) => ({
      input: total.input + result.tokens.input,
      output: total.output + result.tokens.output,
    }),
    { input: 0, output: 0 },
  );
  return {
    episodesEnqueued,
    done: jobCounts['DONE'] ?? 0,
    dead: jobCounts['DEAD'] ?? 0,
    pendingOrRunning: (jobCounts['PENDING'] ?? 0) + (jobCounts['RUNNING'] ?? 0),
    factsCommitted: Object.fromEntries(
      facts.rows.map((row) => [row.evidence_type, Number(row.count)]),
    ),
    committed,
    episodesProcessed: results.length,
    triagedIn: results.filter((result) => result.triagedIn).length,
    triagePassRate:
      results.length === 0
        ? 0
        : results.filter((result) => result.triagedIn).length / results.length,
    tokens,
    estimatedCostUsd: null,
    wallClockMs: Date.now() - startedAt,
  };
}

export async function runBackfill(
  control: Client,
  engine: IngestEngine,
  options: {
    organizationIds?: number[];
    signal?: AbortSignal;
    workerId?: string;
    onProgress?: (progress: BackfillProgress) => void;
  } = {},
): Promise<BackfillProgress> {
  options.signal?.throwIfAborted();
  const organizationIds =
    options.organizationIds ?? (await enabledOrganizationIds(control));
  const workerId = options.workerId ?? `backfill-${hostname()}`;
  const startedAt = Date.now();
  const episodes = await enumerateBackfillEpisodes(control, organizationIds);
  const results: IngestResult[] = [];
  let episodesEnqueued = 0;
  await reclaimStaleJobs(control);
  const claimBackfillJob = async (): Promise<MemoryJob | null> => {
    options.signal?.throwIfAborted();
    const job = await claimOne(control, workerId, organizationIds);
    if (job === null) {
      await reclaimStaleJobs(control);
      await waitForBackfillDrainPoll();
    }
    return job;
  };
  for (let offset = 0; offset < episodes.length; offset += 50) {
    options.signal?.throwIfAborted();
    if (process.env.MEMORY_INGEST_PAUSED === '1') break;
    episodesEnqueued += await enqueueBackfillWindow(
      control,
      episodes.slice(offset, offset + 50),
    );
    while (
      !options.signal?.aborted &&
      process.env.MEMORY_INGEST_PAUSED !== '1' &&
      (await drainableBackfillJobs(control, organizationIds)) >= 10
    ) {
      const job = await claimBackfillJob();
      if (job === null) continue;
      const result = await processJob(job, {
        control,
        engine,
        workerId,
        signal: options.signal,
      });
      if (result !== null) results.push(result);
    }
    options.onProgress?.(
      await readBackfillProgress(
        control,
        startedAt,
        episodesEnqueued,
        results,
        episodes.slice(0, offset + 50),
      ),
    );
  }
  while (
    !options.signal?.aborted &&
    process.env.MEMORY_INGEST_PAUSED !== '1' &&
    (await drainableBackfillJobs(control, organizationIds)) > 0
  ) {
    const job = await claimBackfillJob();
    if (job === null) continue;
    const result = await processJob(job, {
      control,
      engine,
      workerId,
      signal: options.signal,
    });
    if (result !== null) results.push(result);
  }
  return readBackfillProgress(
    control,
    startedAt,
    episodesEnqueued,
    results,
    episodes,
  );
}

export async function runEntityBackfill(
  store: EntityBackfillStore,
  engine: EntityBackfillEngine,
  organizationIds: number[],
  onProgress?: (progress: EntityBackfillProgress) => void,
  signal?: AbortSignal,
): Promise<EntityBackfillProgress> {
  const progress: EntityBackfillProgress = {
    organizations: 0,
    facts: 0,
    batches: 0,
    linked: 0,
    created: 0,
    aliased: 0,
  };
  for (const organizationId of organizationIds) {
    signal?.throwIfAborted();
    for await (const facts of store.streamFactsWithoutEntities(
      organizationId,
      MEMORY_CONSTANTS.ENTITY_BACKFILL_BATCH,
    )) {
      signal?.throwIfAborted();
      const stats = await engine.backfillEntities(
        organizationId,
        facts,
        signal ? { signal } : undefined,
      );
      signal?.throwIfAborted();
      progress.facts += facts.length;
      progress.batches += 1;
      progress.linked += stats.linked;
      progress.created += stats.created;
      progress.aliased += stats.aliased;
      onProgress?.({ ...progress });
    }
    progress.organizations += 1;
  }
  return progress;
}

export async function expireFullyExcludedFacts(
  control: Client,
  organizationId?: number,
): Promise<QueryResult> {
  const orgFilter =
    organizationId === undefined ? '' : 'AND f.organization_id = $1';
  return control.query(
    `
    UPDATE memory_facts f SET expired_at = now()
    WHERE f.expired_at IS NULL
      ${orgFilter}
      AND EXISTS (
        SELECT 1 FROM memory_fact_sources s
        JOIN organization_users ou
          ON ou.organization_id = f.organization_id
         AND ou.user_id = s.actor_user_id
        WHERE s.fact_id = f.id AND ou.memory_excluded = true
      )
      AND NOT EXISTS (
        SELECT 1 FROM memory_fact_sources s
        LEFT JOIN organization_users ou
          ON ou.organization_id = f.organization_id
         AND ou.user_id = s.actor_user_id
        WHERE s.fact_id = f.id
          AND (s.actor_user_id IS NULL OR ou.memory_excluded IS NOT TRUE)
      )
  `,
    organizationId === undefined ? [] : [organizationId],
  );
}

export async function runSweeps(
  control: Client,
  log: WebLogger = logger,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  const startedAt = Date.now();
  if (signal?.aborted) return;
  const expired = await control.query(`
    UPDATE memory_facts f SET expired_at = now()
    WHERE f.expired_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM memory_fact_sources s
        WHERE s.fact_id = f.id AND s.transcript_turn_id IS NOT NULL
      )
  `);
  if (signal?.aborted) return;
  const excludedParticipantFacts = await expireFullyExcludedFacts(control);
  if (signal?.aborted) return;
  const deleted = await control.query(
    `DELETE FROM memory_search_logs
     WHERE created_at < now() - interval '${MEMORY_CONSTANTS.SEARCH_LOG_TTL_DAYS} days'`,
  );
  if (signal?.aborted) return;
  const deletedEvalPairs = await control.query(
    `DELETE FROM memory_eval_pairs
     WHERE organization_id IS NOT NULL
       AND (query_key_version IS NOT NULL OR slice = $1)
       AND COALESCE(source_log_created_at, created_at)
         < now() - interval '${MEMORY_CONSTANTS.SEARCH_LOG_TTL_DAYS} days'`,
    [FEEDBACK_NEGATIVE_REJECTED_SLICE],
  );
  if (signal?.aborted) return;
  const clearedEvidence = await control.query(
    `UPDATE memory_usefulness_judgments
     SET evidence_quote_encrypted = NULL, evidence_key_version = NULL
     WHERE search_log_id IS NULL
       AND (evidence_quote_encrypted IS NOT NULL
         OR evidence_key_version IS NOT NULL)`,
  );
  if (signal?.aborted) return;
  log.info('memory.sweep.done', {
    counts: {
      expiredFacts: expired.rowCount ?? 0,
      excludedParticipantFacts: excludedParticipantFacts.rowCount ?? 0,
      deletedSearchLogs: deleted.rowCount ?? 0,
      deletedDerivedEvalPairs: deletedEvalPairs.rowCount ?? 0,
      clearedUsefulnessEvidence: clearedEvidence.rowCount ?? 0,
    },
    durationMs: Date.now() - startedAt,
  });
}

export interface MiningRunners {
  syncFeedbackEvalPairs(
    organizationId: number,
    options?: { signal?: AbortSignal },
  ): Promise<SyncFeedbackEvalPairsResult>;
  mineNegativeEvalPairs(
    organizationId: number,
    options?: { signal?: AbortSignal },
  ): Promise<MineNegativeEvalPairsResult>;
  mineNearMissEvalPairs(
    organizationId: number,
    options?: { signal?: AbortSignal },
  ): Promise<MineNearMissEvalPairsResult>;
}

export interface MiningPassDependencies {
  signal?: AbortSignal;
  control: Client;
  logger?: WebLogger;
  runners?: MiningRunners;
}

export async function runMiningPass(
  dependencies: MiningPassDependencies,
): Promise<void> {
  const { control, logger: log = logger, signal } = dependencies;
  let completed = 0;
  const aborted = (): boolean => {
    if (!signal?.aborted) return false;
    log.info('memory.mining.aborted', { organizationsCompleted: completed });
    return true;
  };
  if (aborted()) return;
  if (isMemoryIngestPaused()) {
    log.info('memory.mining.skipped_paused');
    return;
  }
  const runners =
    dependencies.runners ??
    (await (async (): Promise<MiningRunners> => {
      const [feedbackEval, nearmissEval] = await Promise.all([
        import('@/lib/memory/feedback-eval'),
        import('@/lib/memory/nearmiss-eval'),
      ]);
      return {
        syncFeedbackEvalPairs: feedbackEval.syncFeedbackEvalPairs,
        mineNegativeEvalPairs: feedbackEval.mineNegativeEvalPairs,
        mineNearMissEvalPairs: nearmissEval.mineNearMissEvalPairs,
      };
    })());
  if (aborted()) return;
  const organizations = await control.query<{
    organization_id: number;
    external_id: string;
  }>(
    `SELECT recent.organization_id, organizations.external_id
     FROM (
       SELECT DISTINCT organization_id FROM (
         SELECT organization_id FROM memory_fact_feedback
         WHERE created_at > now() - ($1 * interval '1 day')
         UNION ALL
         SELECT organization_id FROM memory_search_logs
         WHERE created_at > now() - ($1 * interval '1 day')
       ) signal
     ) recent
     JOIN organizations ON organizations.id = recent.organization_id WHERE organizations.personal_owner_user_id IS NULL AND organizations.deleted_at IS NULL`,
    [MINING_RECENT_SIGNAL_DAYS],
  );
  if (aborted()) return;
  for (const organization of organizations.rows) {
    if (aborted()) return;
    const organizationId = organization.organization_id;
    try {
      if (!(await isOrganizationMemoryEnabled(organization.external_id))) {
        log.info('memory.mining.skipped_disabled_org', {
          orgId: organizationId,
        });
        continue;
      }
      if (aborted()) return;
      const feedback = await runners.syncFeedbackEvalPairs(
        organizationId,
        ...(signal ? [{ signal }] : []),
      );
      if (aborted()) return;
      const negative = await runners.mineNegativeEvalPairs(
        organizationId,
        ...(signal ? [{ signal }] : []),
      );
      if (aborted()) return;
      const nearMiss = await runners.mineNearMissEvalPairs(
        organizationId,
        ...(signal ? [{ signal }] : []),
      );
      if (aborted()) return;
      completed += 1;
      log.info('memory.mining.org_done', {
        orgId: organizationId,
        feedback,
        negative,
        nearMiss,
      });
    } catch (error) {
      if (isMemoryCancellation(error, signal)) {
        log.info('memory.mining.aborted', {
          organizationsCompleted: completed,
        });
        return;
      }
      log.warn('memory.mining.org_failed', {
        orgId: organizationId,
        ...safeErrorMeta(error),
      });
    }
  }
}

export interface AutoCalibrationRunners {
  runInjectionJudgingAndCalibration(
    organizationId: number,
    options?: { signal?: AbortSignal },
  ): Promise<InjectionJudgingAndCalibrationResult>;
  applyAutoCalibrationRecommendations(
    recommendations: OrganizationCalibrationRecommendation[],
    options?: { signal?: AbortSignal },
  ): Promise<AutoCalibrationApplyResult>;
}

export interface AutoCalibrationPassDependencies {
  signal?: AbortSignal;
  control: Pick<Client, 'query'>;
  logger?: Pick<WebLogger, 'info' | 'warn'>;
  runners?: AutoCalibrationRunners;
}

export async function runAutoCalibrationPass(
  dependencies: AutoCalibrationPassDependencies,
): Promise<void> {
  const { control, logger: log = logger, signal } = dependencies;
  let completed = 0;
  const recommendations: OrganizationCalibrationRecommendation[] = [];
  const aborted = (): boolean => {
    if (!signal?.aborted) return false;
    log.info('memory.calibration.aborted', {
      organizationsCompleted: completed,
      recommendationsRecorded: recommendations.length,
    });
    return true;
  };
  if (aborted()) return;
  if (!isMemoryAutoCalibrationEnabled()) {
    log.info('memory.calibration.skipped_disabled');
    return;
  }
  if (isMemoryIngestPaused()) {
    log.info('memory.calibration.skipped_paused');
    return;
  }
  const runners =
    dependencies.runners ??
    (await (async (): Promise<AutoCalibrationRunners> => {
      const autoCalibration = await import('@/lib/memory/auto-calibration');
      return {
        runInjectionJudgingAndCalibration:
          autoCalibration.runInjectionJudgingAndCalibration,
        applyAutoCalibrationRecommendations:
          autoCalibration.applyAutoCalibrationRecommendations,
      };
    })());
  if (aborted()) return;
  const organizations = await control.query<{
    organization_id: number;
    external_id: string;
  }>(
    `SELECT recent.organization_id, organizations.external_id
     FROM (
       SELECT DISTINCT organization_id FROM memory_search_logs
       WHERE created_at > now() - ($1 * interval '1 day')
     ) recent
     JOIN organizations ON organizations.id = recent.organization_id WHERE organizations.personal_owner_user_id IS NULL AND organizations.deleted_at IS NULL`,
    [AUTO_CALIBRATION_RECENT_SIGNAL_DAYS],
  );
  for (const organization of organizations.rows) {
    if (aborted()) return;
    const organizationId = organization.organization_id;
    try {
      if (!(await isOrganizationMemoryEnabled(organization.external_id))) {
        log.info('memory.calibration.skipped_disabled_org', {
          orgId: organizationId,
        });
        continue;
      }
      if (aborted()) return;
      const result = await runners.runInjectionJudgingAndCalibration(
        organizationId,
        ...(signal ? [{ signal }] : []),
      );
      recommendations.push({ organizationId, result });
      if (aborted()) return;
      completed += 1;
      log.info('memory.calibration.org_done', {
        orgId: organizationId,
        result,
      });
    } catch (error) {
      if (isMemoryCancellation(error, signal)) {
        log.info('memory.calibration.aborted', {
          organizationsCompleted: completed,
          recommendationsRecorded: recommendations.length,
        });
        return;
      }
      log.warn('memory.calibration.org_failed', {
        orgId: organizationId,
        ...safeErrorMeta(error),
      });
    }
  }
  if (aborted()) return;
  const applied = await runners.applyAutoCalibrationRecommendations(
    recommendations,
    ...(signal ? [{ signal }] : []),
  );
  if (aborted()) return;
  log.info('memory.calibration.pass_done', {
    organizationsCompleted: recommendations.length,
    applied,
  });
}

export interface AutoCalibrationTask {
  current: Promise<void> | null;
}

export function scheduleAutoCalibrationPass(
  task: AutoCalibrationTask,
  dependencies: AutoCalibrationPassDependencies,
): boolean {
  if (task.current !== null) return false;
  const log = dependencies.logger ?? logger;
  const pass = runAutoCalibrationPass(dependencies).catch((error) => {
    if (isMemoryCancellation(error, dependencies.signal)) {
      log.info('memory.calibration.aborted', { organizationsCompleted: 0 });
      return;
    }
    log.warn('memory.calibration.pass_failed', {
      error: messageOf(error),
    });
  });
  task.current = pass;
  void pass.finally(() => {
    if (task.current === pass) task.current = null;
  });
  return true;
}

export interface UsefulnessRunners {
  runUsefulnessJudging(
    organizationId: number,
    options?: { signal?: AbortSignal },
  ): Promise<UsefulnessJudgingResult>;
}

export interface UsefulnessPassDependencies {
  signal?: AbortSignal;
  control: Pick<Client, 'query'>;
  logger?: Pick<WebLogger, 'info' | 'warn'>;
  runners?: UsefulnessRunners;
}

export async function runUsefulnessPass(
  dependencies: UsefulnessPassDependencies,
): Promise<void> {
  const { control, logger: log = logger, signal } = dependencies;
  let completed = 0;
  const aborted = (): boolean => {
    if (!signal?.aborted) return false;
    log.info('memory.usefulness.aborted', {
      organizationsCompleted: completed,
    });
    return true;
  };
  if (aborted()) return;
  if (!isMemoryUsefulnessJudgeEnabled()) {
    log.info('memory.usefulness.skipped_disabled');
    return;
  }
  if (isMemoryIngestPaused()) {
    log.info('memory.usefulness.skipped_paused');
    return;
  }
  const runners =
    dependencies.runners ??
    (await (async (): Promise<UsefulnessRunners> => {
      const usefulnessJudge = await import('@/lib/memory/usefulness-judge');
      return {
        runUsefulnessJudging: usefulnessJudge.runUsefulnessJudging,
      };
    })());
  if (aborted()) return;
  const organizations = await control.query<{
    organization_id: number;
    external_id: string;
  }>(
    `SELECT recent.organization_id, organizations.external_id
     FROM (
       SELECT DISTINCT organization_id FROM memory_search_logs
       WHERE created_at > now() - ($1 * interval '1 day')
         AND holdout = false
         AND (delivery_outcome = 'delivered'
              OR (delivery_outcome IS NULL AND delivered_at IS NOT NULL))
     ) recent
     JOIN organizations ON organizations.id = recent.organization_id WHERE organizations.personal_owner_user_id IS NULL AND organizations.deleted_at IS NULL`,
    [USEFULNESS_RECENT_SIGNAL_DAYS],
  );
  let organizationsCompleted = 0;
  for (const organization of organizations.rows) {
    if (aborted()) return;
    const organizationId = organization.organization_id;
    try {
      if (!(await isOrganizationMemoryEnabled(organization.external_id))) {
        log.info('memory.usefulness.skipped_disabled_org', {
          orgId: organizationId,
        });
        continue;
      }
      if (aborted()) return;
      const result = await runners.runUsefulnessJudging(
        organizationId,
        ...(signal ? [{ signal }] : []),
      );
      organizationsCompleted += 1;
      if (aborted()) return;
      completed += 1;
      log.info('memory.usefulness.org_done', {
        orgId: organizationId,
        result,
      });
    } catch (error) {
      if (isMemoryCancellation(error, signal)) {
        log.info('memory.usefulness.aborted', {
          organizationsCompleted: completed,
        });
        return;
      }
      log.warn('memory.usefulness.org_failed', {
        orgId: organizationId,
        ...safeErrorMeta(error),
      });
    }
  }
  if (aborted()) return;
  log.info('memory.usefulness.pass_done', { organizationsCompleted });
}

export interface UsefulnessTask {
  current: Promise<void> | null;
}

export function scheduleUsefulnessPass(
  task: UsefulnessTask,
  dependencies: UsefulnessPassDependencies,
): boolean {
  if (task.current !== null) return false;
  const log = dependencies.logger ?? logger;
  const pass = runUsefulnessPass(dependencies).catch((error) => {
    if (isMemoryCancellation(error, dependencies.signal)) {
      log.info('memory.usefulness.aborted', { organizationsCompleted: 0 });
      return;
    }
    log.warn('memory.usefulness.pass_failed', {
      error: messageOf(error),
    });
  });
  task.current = pass;
  void pass.finally(() => {
    if (task.current === pass) task.current = null;
  });
  return true;
}

export async function runMemorySyncMaintenancePass(
  pass: 'retention' | 'origin-policy',
  signal?: AbortSignal,
  log: Pick<WebLogger, 'info' | 'warn'> = logger,
): Promise<void> {
  try {
    const maintenance = await import('@/lib/memory-sync/maintenance');
    if (pass === 'retention') {
      await maintenance.runMemorySyncRetentionPass({ signal, logger: log });
    } else {
      await maintenance.runMemorySyncOriginPolicyPass({ signal, logger: log });
    }
  } catch (error) {
    log.warn(
      isMemoryCancellation(error, signal)
        ? 'memory_sync.maintenance.aborted'
        : 'memory_sync.maintenance.failed',
      { pass, error: messageOf(error) },
    );
  }
}

export interface MemorySyncConsolidationTask {
  current: Promise<void> | null;
}

const MEMORY_SYNC_WORKER_PROCESS_ID = randomUUID();
const MEMORY_SYNC_HOLDER_HOST_MAX_CHARS = 64;

export function scheduleMemorySyncConsolidationPass(
  task: MemorySyncConsolidationTask,
  input: {
    readonly workerId: string;
    readonly signal?: AbortSignal;
    readonly logger?: Pick<WebLogger, 'info' | 'warn'>;
  },
): boolean {
  if (task.current !== null) return false;
  const log = input.logger ?? logger;
  const pass = (async (): Promise<void> => {
    const [consolidation, runtime] = await Promise.all([
      import('@/lib/memory-sync/cloud-consolidation'),
      import('@/lib/memory-sync/cloud-consolidation-runtime'),
    ]);
    await consolidation.runMemorySyncCloudConsolidationPass(
      runtime.cloudConsolidationDependencies({
        workerId: `cloud-consolidation:${input.workerId.slice(
          0,
          MEMORY_SYNC_HOLDER_HOST_MAX_CHARS,
        )}:${MEMORY_SYNC_WORKER_PROCESS_ID}`,
        signal: input.signal,
        logger: log,
      }),
    );
  })().catch((error: unknown) => {
    log.warn(
      isMemoryCancellation(error, input.signal)
        ? 'memory_sync.consolidation.aborted'
        : 'memory_sync.consolidation.pass_failed',
      { error: messageOf(error) },
    );
  });
  task.current = pass;
  void pass.finally(() => {
    if (task.current === pass) task.current = null;
  });
  return true;
}

async function loadMountedSecrets(): Promise<void> {
  const { ensureDatabaseUrl } = await import('../../docker/database-url.mjs');
  ensureDatabaseUrl(process.env, process.env.CANOPY_SECRET_FILES_DIR);
}

function requestedOrganizationId(argv: string[]): number | null {
  const index = argv.indexOf('--org');
  if (index === -1) return null;
  const raw = argv[index + 1];
  const organizationId = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isSafeInteger(organizationId) || organizationId <= 0) {
    throw new Error('--org requires a positive integer organization id');
  }
  return organizationId;
}

export async function main(): Promise<void> {
  let control: Client | undefined;
  let prisma: { $disconnect(): Promise<void> } | undefined;
  let heartbeatFileTimer: ReturnType<typeof setInterval> | undefined;
  let stopping = false;
  let wake: (() => void) | undefined;
  let currentJob: string | null = null;
  let loop: Promise<void> = Promise.resolve();
  const autoCalibrationTask: AutoCalibrationTask = { current: null };
  const usefulnessTask: UsefulnessTask = { current: null };
  const memorySyncConsolidationTask: MemorySyncConsolidationTask = {
    current: null,
  };
  let notifyShutdown!: () => void;
  const shutdownStarted = new Promise<void>((resolve) => {
    notifyShutdown = resolve;
  });
  const shutdown = createWorkerShutdown({
    logger,
    eventPrefix: 'memory.shutdown',
    drainMs: readDurationMs(
      process.env,
      'MEMORY_WORKER_SHUTDOWN_DRAIN_MS',
      45_000,
    ),
    cleanupMs: readDurationMs(
      process.env,
      'MEMORY_WORKER_SHUTDOWN_CLEANUP_MS',
      10_000,
    ),
    stopAccepting: () => {
      stopping = true;
      wake?.();
      notifyShutdown();
    },
    drain: () => [
      loop,
      ...(autoCalibrationTask.current ? [autoCalibrationTask.current] : []),
      ...(usefulnessTask.current ? [usefulnessTask.current] : []),
      ...(memorySyncConsolidationTask.current
        ? [memorySyncConsolidationTask.current]
        : []),
    ],
    inFlight: () => ({
      jobId: currentJob,
      calibration: autoCalibrationTask.current !== null,
      usefulness: usefulnessTask.current !== null,
      memorySyncConsolidation: memorySyncConsolidationTask.current !== null,
    }),
    cleanup: {
      heartbeat: () => {
        clearInterval(heartbeatFileTimer);
      },
      control: async () => {
        await control?.end();
      },
      prisma: async () => {
        await prisma?.$disconnect();
      },
      launchDarkly: closeLaunchDarklyServerClient,
    },
  });
  const onTerm = () => shutdown.onSignal('SIGTERM');
  const onInt = () => shutdown.onSignal('SIGINT');
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onInt);
  const signal = shutdown.signal;
  loop = Promise.resolve()
    .then(async () => {
      await loadMountedSecrets();
      if (stopping) return;
      assertWorkerEnv();
      if (!process.argv.includes('--selfcheck')) {
        ({ prisma } = await import('@/lib/prisma'));
        if (stopping) return;
      }
      control = new Client({ connectionString: process.env.DATABASE_URL });
      await control.connect();
      if (stopping) return;
      if (process.argv.includes('--selfcheck')) {
        const result = await control.query<{ version: string }>(
          'SELECT version()',
        );
        process.stdout.write(
          `memory-worker selfcheck ok; node=${process.version}; postgres=${result.rows[0]?.version ?? 'unknown'}\n`,
        );
        return;
      }
      const { getMemoryEngine } = await import('@/lib/memory/engine');
      if (stopping) return;
      if (process.argv.includes('--entity-backfill')) {
        const { PrismaMemoryStore } = await import('@/lib/memory/store');
        if (stopping) return;
        const requested = requestedOrganizationId(process.argv);
        const organizationIds =
          requested === null
            ? await enabledOrganizationIds(control)
            : [requested];
        if (stopping) return;
        const progress = await runEntityBackfill(
          new PrismaMemoryStore(),
          getMemoryEngine(),
          organizationIds,
          (window) => process.stdout.write(`${JSON.stringify(window)}\n`),
          signal,
        );
        if (!stopping)
          process.stdout.write(
            `${JSON.stringify({ event: 'memory.entity_backfill.done', ...progress })}\n`,
          );
        return;
      }
      if (process.argv.includes('--backfill')) {
        const progress = await runBackfill(control, getMemoryEngine(), {
          signal,
          onProgress: (window) =>
            process.stdout.write(`${JSON.stringify(window)}\n`),
        });
        if (!stopping)
          process.stdout.write(
            `${JSON.stringify({ event: 'memory.backfill.done', ...progress })}\n`,
          );
        return;
      }
      const workerId = process.env.HOSTNAME || hostname();
      const initialDelay = (name: string, fallback: number) =>
        readDurationMs(
          process.env,
          `MEMORY_WORKER_${name}_INITIAL_DELAY_MS`,
          fallback,
        );
      let nextSweepAt =
        Date.now() + initialDelay('SWEEP', SWEEP_INITIAL_DELAY_MS);
      let nextMiningAt =
        Date.now() + initialDelay('MINING', MINING_INITIAL_DELAY_MS);
      let nextAutoCalibrationAt =
        Date.now() +
        initialDelay('AUTO_CALIBRATION', AUTO_CALIBRATION_INITIAL_DELAY_MS);
      let nextUsefulnessAt =
        Date.now() + initialDelay('USEFULNESS', USEFULNESS_INITIAL_DELAY_MS);
      let nextMemorySyncRetentionAt =
        Date.now() +
        initialDelay(
          'MEMORY_SYNC_RETENTION',
          MEMORY_SYNC_RETENTION_INITIAL_DELAY_MS,
        );
      let nextMemorySyncConsolidationAt =
        Date.now() +
        initialDelay(
          'MEMORY_SYNC_CONSOLIDATION',
          MEMORY_SYNC_CONSOLIDATION_INITIAL_DELAY_MS,
        );
      let nextMemorySyncOriginPolicyAt =
        Date.now() +
        initialDelay(
          'MEMORY_SYNC_ORIGIN_POLICY',
          MEMORY_SYNC_ORIGIN_POLICY_INITIAL_DELAY_MS,
        );
      const writeHeartbeatFile = (): Promise<void> =>
        writeFile(HEARTBEAT_FILE, `${Date.now()}\n`).catch((error) =>
          logger.error('Memory heartbeat file write failed', {
            error: messageOf(error),
          }),
        );
      await writeHeartbeatFile();
      if (stopping) return;
      heartbeatFileTimer = setInterval(() => {
        void writeHeartbeatFile();
      }, MEMORY_CONSTANTS.HEARTBEAT_MS);
      heartbeatFileTimer.unref();
      logger.info('memory.worker.ready', { workerId });
      while (!stopping) {
        if (Date.now() >= nextSweepAt) {
          await runSweeps(control, logger, signal);
          if (stopping) break;
          nextSweepAt = Date.now() + SWEEP_INTERVAL_MS;
        }
        if (Date.now() >= nextMemorySyncRetentionAt) {
          await runMemorySyncMaintenancePass('retention', signal);
          if (stopping) break;
          nextMemorySyncRetentionAt =
            Date.now() + MEMORY_SYNC_RETENTION_INTERVAL_MS;
        }
        if (
          Date.now() >= nextMemorySyncConsolidationAt &&
          scheduleMemorySyncConsolidationPass(memorySyncConsolidationTask, {
            workerId,
            signal,
          })
        ) {
          nextMemorySyncConsolidationAt =
            Date.now() + MEMORY_SYNC_CONSOLIDATION_INTERVAL_MS;
        }
        if (stopping) break;
        if (Date.now() >= nextMemorySyncOriginPolicyAt) {
          await runMemorySyncMaintenancePass('origin-policy', signal);
          if (stopping) break;
          nextMemorySyncOriginPolicyAt =
            Date.now() + MEMORY_SYNC_ORIGIN_POLICY_INTERVAL_MS;
        }
        if (Date.now() >= nextMiningAt) {
          try {
            await runMiningPass({ control, signal });
          } catch (error) {
            logger.warn(
              isMemoryCancellation(error, signal)
                ? 'memory.mining.aborted'
                : 'memory.mining.pass_failed',
              { error: messageOf(error) },
            );
          }
          if (stopping) break;
          nextMiningAt = Date.now() + MINING_INTERVAL_MS;
        }
        if (
          Date.now() >= nextAutoCalibrationAt &&
          scheduleAutoCalibrationPass(autoCalibrationTask, { control, signal })
        ) {
          nextAutoCalibrationAt = Date.now() + AUTO_CALIBRATION_INTERVAL_MS;
        }
        if (stopping) break;
        if (
          Date.now() >= nextUsefulnessAt &&
          scheduleUsefulnessPass(usefulnessTask, { control, signal })
        ) {
          nextUsefulnessAt = Date.now() + USEFULNESS_INTERVAL_MS;
        }
        if (stopping) break;
        let claimed = false;
        if (!isMemoryIngestPaused()) {
          await reclaimStaleJobs(control);
          if (stopping) break;
          const job = await claimOne(control, workerId);
          if (job !== null) {
            if (stopping) {
              await releaseJob(job, control, workerId);
              break;
            }
            logger.info('memory.job.claimed', jobMeta(job));
            currentJob = job.id;
            try {
              await processJob(job, {
                control,
                engine: getMemoryEngine(),
                workerId,
                signal,
              });
            } finally {
              currentJob = null;
            }
            claimed = true;
          }
        }
        if (!stopping && !claimed) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, MEMORY_CONSTANTS.WORKER_POLL_MS);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          wake = undefined;
        }
      }
    })
    .catch((error: unknown) => {
      if (!isMemoryCancellation(error, signal)) throw error;
    });
  const handledLoop = loop.catch((error: unknown) => {
    if (!isMemoryCancellation(error, signal)) {
      logger.error('Memory worker failed', safeErrorMeta(error));
      void shutdown.run(error);
    }
  });
  await Promise.race([handledLoop, shutdownStarted]);
  await shutdown.run();
}

if (process.env.JEST_WORKER_ID === undefined) {
  installWorkerProcessHandlers(logger);
  void main().catch((error) => {
    logger.error('Memory worker failed', safeErrorMeta(error));
    process.exitCode = 1;
  });
}
