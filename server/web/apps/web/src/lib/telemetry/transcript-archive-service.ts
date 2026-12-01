import { createHash } from 'node:crypto';
import { safeErrorMeta } from '@canopy/backend-logging';
import { mapSharedContainerStorageOperations } from '@/lib/gcp/object-storage';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';
import { decryptTelemetryBody, type TelemetryEnv } from './secret-encryption';
import {
  MAX_TRANSCRIPT_ARCHIVE_OBJECT_BYTES,
  readTranscriptArchiveObject,
  TRANSCRIPT_ARCHIVE_RECORD_JSONL_OVERHEAD_BYTES,
  writeTranscriptArchiveObject,
} from './transcript-archive-storage';

export const TRANSCRIPT_BODY_HOT_DAYS = 30;
export const DEFAULT_ARCHIVE_SESSION_LIMIT = 128;
export const DEFAULT_ARCHIVE_BYTE_LIMIT = 64 * 1024 * 1024;
const DEFAULT_ARCHIVE_TRANSACTION_OPTIONS = {
  maxWait: 5_000,
  timeout: 30_000,
} as const;
const DEFAULT_ARCHIVE_STATEMENT_TIMEOUT_MS = 25_000;
const logger = loggerFor('transcript-archive-service');

function positiveIntegerOr(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveArchiveTransactionOptions(env: TelemetryEnv): {
  maxWait: number;
  timeout: number;
} {
  return {
    maxWait: positiveIntegerOr(
      env.TRANSCRIPT_ARCHIVE_TRANSACTION_MAX_WAIT_MS,
      DEFAULT_ARCHIVE_TRANSACTION_OPTIONS.maxWait,
    ),
    timeout: positiveIntegerOr(
      env.TRANSCRIPT_ARCHIVE_TRANSACTION_TIMEOUT_MS,
      DEFAULT_ARCHIVE_TRANSACTION_OPTIONS.timeout,
    ),
  };
}

/**
 * A short, non-reversible tag for correlating an archive object across logs.
 * The object key embeds the owner scope, worktree and chat identifiers, so it
 * is hashed rather than logged: these worker logs ship to Datadog.
 */
function objectKeyTag(objectKey: string): string {
  return createHash('sha256').update(objectKey).digest('hex').slice(0, 12);
}

/**
 * Days a session stays hot in Postgres before its bodies become archivable.
 *
 * The 30-day default is the measured value: the memory pipeline's observed max
 * lag is 22.75 days and the amend tail terminates at 30. The override exists so
 * the window can be *widened* per environment during rollout without a deploy;
 * narrowing it below the memory lag risks archiving sessions the memory worker
 * still needs, and is only safe alongside the pending/running ingest-job gate
 * in `claimArchiveCandidates`. A non-positive or non-integer value is ignored
 * rather than clamped, so a typo fails safe to the default instead of
 * silently archiving recent sessions.
 */
export function resolveTranscriptHotDays(env: TelemetryEnv): number {
  return positiveIntegerOr(
    env.TRANSCRIPT_ARCHIVE_HOT_DAYS,
    TRANSCRIPT_BODY_HOT_DAYS,
  );
}

interface ArchiveCandidateRow {
  id: number;
  externalId: string;
  encryptedBody: string;
  keyVersion: string;
  updatedAt: Date;
  worktreeId: number;
  worktreeExternalId: string;
  clientChatId: string | null;
  ownerType: string;
  ownerUserId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationId: number | null;
}

interface ArchiveSession {
  anchorId: number;
  objectKey: string;
  rows: ArchiveCandidateRow[];
}

type ArchiveSessionOutcome =
  | { ok: true; objectKey: string; updated: number; pointerMs: number }
  | {
      ok: false;
      anchorId: number;
      objectKey: string;
      stage: 'upload' | 'pointer';
      enqueued: boolean;
      pointerMs: number;
      // The caught value is carried raw so the log site can reduce it to
      // message-free metadata; storage error messages can echo object paths.
      error: unknown;
    };

export interface TranscriptDrainResult {
  archived: number;
  hasMore: boolean;
}

/** Per-session failures are reported here instead of rejecting the batch. */
export interface ArchiveColdTranscriptBodiesResult extends TranscriptDrainResult {
  sessions: number;
  failedSessions: number;
  unreferencedSessions: number;
  claimMs: number;
  pointerMs: number;
  slowestPointerMs: number;
  /** One representative turn id per failed/skipped session, for run-local exclusion. */
  failedSessionAnchorIds: number[];
}

function ownerScope(row: ArchiveCandidateRow): string {
  if (row.ownerType === 'ORGANIZATION' && row.ownerOrganizationId !== null) {
    return `organization-${row.ownerOrganizationId}`;
  }
  if (row.ownerType === 'TEAM' && row.ownerOrganizationTeamId !== null) {
    return `team-${row.ownerOrganizationTeamId}`;
  }
  if (row.ownerUserId !== null) return `user-${row.ownerUserId}`;
  throw new Error(`Transcript turn ${row.externalId} has no owner scope.`);
}

function sessionKey(row: ArchiveCandidateRow): string {
  return `${row.worktreeId}\u001f${row.clientChatId ?? row.externalId}`;
}

function objectKeyFor(rows: readonly ArchiveCandidateRow[]): string {
  const first = rows[0];
  if (!first) throw new Error('Cannot archive an empty transcript session.');
  let sealSeq = first.updatedAt.getTime();
  for (let index = 1; index < rows.length; index += 1) {
    sealSeq = Math.max(sealSeq, rows[index]!.updatedAt.getTime());
  }
  return [
    'transcripts',
    ownerScope(first),
    encodeURIComponent(first.worktreeExternalId),
    encodeURIComponent(first.clientChatId ?? first.externalId),
    `${sealSeq}.jsonl`,
  ].join('/');
}

async function enqueueUnreferencedArchiveObject(
  objectKey: string,
): Promise<void> {
  await prisma.transcriptArchiveObjectDeletion.upsert({
    where: { objectKey },
    update: {},
    create: { objectKey },
  });
}

async function claimArchiveCandidates(input: {
  cutoff: Date;
  limit: number;
  byteLimit: number;
  objectLimit: number;
  excludeSessionAnchorIds: readonly number[];
  env: TelemetryEnv;
}): Promise<ArchiveCandidateRow[]> {
  const statementTimeoutMs = positiveIntegerOr(
    input.env.TRANSCRIPT_ARCHIVE_STATEMENT_TIMEOUT_MS,
    DEFAULT_ARCHIVE_STATEMENT_TIMEOUT_MS,
  );
  const rawWorkMem = input.env.TRANSCRIPT_ARCHIVE_CLAIM_WORK_MEM?.trim();
  const workMem =
    rawWorkMem && /^\d+(kB|MB|GB)$/.test(rawWorkMem) ? rawWorkMem : null;
  const failedSessionFilter =
    input.excludeSessionAnchorIds.length === 0
      ? Prisma.empty
      : Prisma.sql`
          AND NOT EXISTS (
            SELECT 1 FROM transcript_turns prior_failure
            WHERE prior_failure.id IN (${Prisma.join(input.excludeSessionAnchorIds)})
              AND prior_failure.worktree_id = t.worktree_id
              AND COALESCE(
                    prior_failure.client_chat_id,
                    prior_failure.external_id::text
                  ) = COALESCE(t.client_chat_id, t.external_id::text)
          )`;
  return prisma.$transaction(async (tx) => {
    // set_config(..., is_local => true) is SET LOCAL expressed as a
    // parameterisable function. These settings therefore apply only to the
    // claim transaction and cannot leak through the pooled connection.
    // statement_timeout is the real query-work bound; the interactive
    // transaction timeout below only rejects an over-budget commit.
    await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(statementTimeoutMs)}, true)`;
    if (workMem) {
      await tx.$queryRaw`SELECT set_config('work_mem', ${workMem}, true)`;
    }
    return tx.$queryRaw<ArchiveCandidateRow[]>(Prisma.sql`
      WITH eligible_sessions AS (
        SELECT t.worktree_id,
               COALESCE(t.client_chat_id, t.external_id::text) AS chat_id,
               SUM(
                 octet_length(t.encrypted_body) +
                 octet_length(t.external_id::text) +
                 ${TRANSCRIPT_ARCHIVE_RECORD_JSONL_OVERHEAD_BYTES}
               )::bigint AS object_bytes,
               MAX(t.updated_at) AS newest_updated_at
        FROM transcript_turns t
        WHERE t.encrypted_body IS NOT NULL
          AND t.updated_at < ${input.cutoff}
          ${failedSessionFilter}
          AND NOT EXISTS (
            SELECT 1 FROM transcript_turns live
            WHERE live.worktree_id = t.worktree_id
              AND COALESCE(live.client_chat_id, live.external_id::text) =
                  COALESCE(t.client_chat_id, t.external_id::text)
              AND live.updated_at >= ${input.cutoff}
          )
          AND NOT EXISTS (
            SELECT 1 FROM transcript_turns live
            WHERE live.worktree_id = t.worktree_id
              AND COALESCE(live.client_chat_id, live.external_id::text) =
                  COALESCE(t.client_chat_id, t.external_id::text)
              AND live.status = 'RUNNING'
          )
          AND NOT EXISTS (
            SELECT 1 FROM memory_ingest_jobs memory_job
            WHERE memory_job.worktree_id = t.worktree_id
              AND memory_job.episode_discriminator =
                  COALESCE(t.client_chat_id, t.external_id::text)
              AND memory_job.status IN ('PENDING', 'RUNNING')
          )
        GROUP BY t.worktree_id,
                 COALESCE(t.client_chat_id, t.external_id::text)
      ), rankable_sessions AS (
        SELECT *
        FROM eligible_sessions
        WHERE object_bytes <= ${input.objectLimit}
        ORDER BY newest_updated_at, worktree_id, chat_id
        LIMIT ${input.limit}
      ), ranked_sessions AS (
        SELECT rankable_sessions.*,
               SUM(object_bytes) OVER (
                 ORDER BY newest_updated_at, worktree_id, chat_id
               ) AS cumulative_bytes
        FROM rankable_sessions
      ), claimed_sessions AS (
        SELECT worktree_id, chat_id
        FROM ranked_sessions
        WHERE cumulative_bytes <= ${input.byteLimit}
      )
      SELECT t.id, t.external_id AS "externalId",
             t.encrypted_body AS "encryptedBody",
             t.key_version AS "keyVersion", t.updated_at AS "updatedAt",
             t.worktree_id AS "worktreeId", w.external_id AS "worktreeExternalId",
             t.client_chat_id AS "clientChatId", t.owner_type::text AS "ownerType",
             t.owner_user_id AS "ownerUserId",
             t.owner_organization_team_id AS "ownerOrganizationTeamId",
             t.owner_organization_id AS "ownerOrganizationId"
      FROM transcript_turns t
      JOIN worktrees w ON w.id = t.worktree_id
      JOIN claimed_sessions claimed
        ON claimed.worktree_id = t.worktree_id
       AND claimed.chat_id = COALESCE(t.client_chat_id, t.external_id::text)
      WHERE t.encrypted_body IS NOT NULL
      ORDER BY t.worktree_id, claimed.chat_id, t.started_at, t.id
      FOR UPDATE OF t SKIP LOCKED
      `);
  }, resolveArchiveTransactionOptions(input.env));
}

function groupSessions(rows: readonly ArchiveCandidateRow[]): {
  sessions: ArchiveSession[];
  skippedSessionAnchorIds: number[];
} {
  const grouped = new Map<string, ArchiveCandidateRow[]>();
  for (const row of rows) {
    const key = sessionKey(row);
    const session = grouped.get(key) ?? [];
    session.push(row);
    grouped.set(key, session);
  }
  const sessions: ArchiveSession[] = [];
  const skippedSessionAnchorIds: number[] = [];
  for (const sessionRows of grouped.values()) {
    const first = sessionRows[0];
    if (!first) continue;
    try {
      sessions.push({
        anchorId: first.id,
        objectKey: objectKeyFor(sessionRows),
        rows: sessionRows,
      });
    } catch (error) {
      skippedSessionAnchorIds.push(first.id);
      // anchorId (a turn id) is enough to correlate with the run's
      // failedSessionAnchorIds; worktree/chat identifiers and the raw error
      // message stay out of these Datadog-shipped logs.
      logger.warn('Skipping transcript archive session', {
        anchorId: first.id,
        ...safeErrorMeta(error),
      });
    }
  }
  return { sessions, skippedSessionAnchorIds };
}

async function tryEnqueueUnreferencedArchiveObject(
  objectKey: string,
): Promise<boolean> {
  try {
    await enqueueUnreferencedArchiveObject(objectKey);
    return true;
  } catch (error) {
    logger.error('Failed to enqueue unreferenced transcript archive object', {
      objectKeyHash: objectKeyTag(objectKey),
      ...safeErrorMeta(error),
    });
    return false;
  }
}

async function archiveSession(input: {
  session: ArchiveSession;
  cutoff: Date;
  now: Date;
  env: TelemetryEnv;
}): Promise<ArchiveSessionOutcome> {
  const { session, cutoff, now, env } = input;
  try {
    await writeTranscriptArchiveObject(
      session.objectKey,
      session.rows.map((row) => ({
        externalId: row.externalId,
        encryptedBody: row.encryptedBody,
      })),
    );
  } catch (error) {
    return {
      ok: false,
      anchorId: session.anchorId,
      objectKey: session.objectKey,
      stage: 'upload',
      enqueued: false,
      pointerMs: 0,
      error,
    };
  }

  let pointerStartedAt: number | null = null;
  try {
    const plaintextBytes = new Map(
      session.rows.map((row) => [
        row.id,
        Buffer.byteLength(
          decryptTelemetryBody(row.encryptedBody, row.keyVersion, row, env),
        ),
      ]),
    );
    pointerStartedAt = Date.now();
    const updates = await prisma.$transaction(
      session.rows.map((row) =>
        prisma.transcriptTurn.updateMany({
          where: {
            id: row.id,
            encryptedBody: row.encryptedBody,
            updatedAt: { lt: cutoff },
          },
          data: {
            encryptedBody: null,
            bodyArchiveKey: session.objectKey,
            bodyArchivedAt: now,
            bodyPlaintextBytes: plaintextBytes.get(row.id),
          },
        }),
      ),
      resolveArchiveTransactionOptions(env),
    );
    const pointerMs = Date.now() - pointerStartedAt;
    const updated = updates.reduce((sum, update) => sum + update.count, 0);
    if (updated === 0) {
      await tryEnqueueUnreferencedArchiveObject(session.objectKey);
    }
    return { ok: true, objectKey: session.objectKey, updated, pointerMs };
  } catch (error) {
    const pointerMs =
      pointerStartedAt === null ? 0 : Date.now() - pointerStartedAt;
    const enqueued = await tryEnqueueUnreferencedArchiveObject(
      session.objectKey,
    );
    return {
      ok: false,
      anchorId: session.anchorId,
      objectKey: session.objectKey,
      stage: 'pointer',
      enqueued,
      pointerMs,
      error,
    };
  }
}

export async function archiveColdTranscriptBodies(
  options: {
    now?: Date;
    limit?: number;
    byteLimit?: number;
    excludeSessionAnchorIds?: readonly number[];
    env?: TelemetryEnv;
  } = {},
): Promise<ArchiveColdTranscriptBodiesResult> {
  const now = options.now ?? new Date();
  const limit = Math.max(
    1,
    Math.trunc(options.limit ?? DEFAULT_ARCHIVE_SESSION_LIMIT),
  );
  const byteLimit = Math.max(
    1,
    Math.trunc(options.byteLimit ?? DEFAULT_ARCHIVE_BYTE_LIMIT),
  );
  const env = options.env ?? process.env;
  const excludeSessionAnchorIds = [
    ...new Set(
      (options.excludeSessionAnchorIds ?? []).filter(
        (id) => Number.isSafeInteger(id) && id > 0,
      ),
    ),
  ];
  const hotDays = resolveTranscriptHotDays(env);
  const cutoff = new Date(now.getTime() - hotDays * 24 * 60 * 60 * 1000);
  const claimStartedAt = Date.now();
  const rows = await claimArchiveCandidates({
    cutoff,
    limit,
    byteLimit,
    objectLimit: Math.min(byteLimit, MAX_TRANSCRIPT_ARCHIVE_OBJECT_BYTES),
    excludeSessionAnchorIds,
    env,
  });
  const claimMs = Date.now() - claimStartedAt;
  const { sessions, skippedSessionAnchorIds } = groupSessions(rows);
  const outcomes = await mapSharedContainerStorageOperations(
    sessions,
    (session) => archiveSession({ session, cutoff, now, env }),
  );
  const successful = outcomes.filter(
    (outcome): outcome is Extract<ArchiveSessionOutcome, { ok: true }> =>
      outcome.ok,
  );
  const failed = outcomes.filter((outcome) => !outcome.ok);
  for (const outcome of failed) {
    // Log only non-identifying fields: the object key (owner/worktree/chat) is
    // hashed and the raw error is reduced to message-free metadata.
    logger.warn('Transcript archive session failed', {
      anchorId: outcome.anchorId,
      objectKeyHash: objectKeyTag(outcome.objectKey),
      stage: outcome.stage,
      enqueued: outcome.enqueued,
      pointerMs: outcome.pointerMs,
      ...safeErrorMeta(outcome.error),
    });
  }
  const pointerMs = outcomes.reduce(
    (sum, outcome) => sum + outcome.pointerMs,
    0,
  );
  return {
    archived: successful.reduce((sum, outcome) => sum + outcome.updated, 0),
    sessions: sessions.length + skippedSessionAnchorIds.length,
    failedSessions: failed.length + skippedSessionAnchorIds.length,
    unreferencedSessions: successful.filter((outcome) => outcome.updated === 0)
      .length,
    claimMs,
    pointerMs,
    slowestPointerMs: outcomes.reduce(
      (slowest, outcome) => Math.max(slowest, outcome.pointerMs),
      0,
    ),
    failedSessionAnchorIds: [
      ...skippedSessionAnchorIds,
      ...failed.map((outcome) => outcome.anchorId),
    ],
    // The byte budget can bind before the session-count limit. Any non-empty
    // successful batch therefore earns one follow-up claim to prove the queue
    // empty. An all-failed batch stops this run so it cannot livelock.
    hasMore: sessions.length > 0 && successful.length > 0,
  };
}

export async function rehydrateTranscriptBodies(
  options: { limit?: number } = {},
): Promise<TranscriptDrainResult> {
  const limit = Math.max(1, Math.trunc(options.limit ?? 500));
  const rows = await prisma.transcriptTurn.findMany({
    where: { encryptedBody: null, bodyArchiveKey: { not: null } },
    orderBy: { id: 'asc' },
    take: limit,
    select: { id: true, externalId: true, bodyArchiveKey: true },
  });
  const cache = new Map<string, Map<string, string>>();
  for (const row of rows) {
    const objectKey = row.bodyArchiveKey;
    if (!objectKey) continue;
    let records = cache.get(objectKey);
    if (!records) {
      records = new Map(
        (await readTranscriptArchiveObject(objectKey)).map((record) => [
          record.externalId,
          record.encryptedBody,
        ]),
      );
      cache.set(objectKey, records);
    }
    const encryptedBody = records.get(row.externalId);
    if (encryptedBody === undefined) {
      throw new Error(
        `Transcript archive ${objectKey} is missing ${row.externalId}.`,
      );
    }
    await prisma.transcriptTurn.updateMany({
      where: { id: row.id, encryptedBody: null, bodyArchiveKey: objectKey },
      data: {
        encryptedBody,
        bodyArchiveKey: null,
        bodyArchivedAt: null,
        bodyPlaintextBytes: null,
      },
    });
  }
  return { archived: rows.length, hasMore: rows.length >= limit };
}
