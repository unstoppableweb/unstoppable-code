import { safeErrorMeta } from '@canopy/backend-logging';
import { loggerFor } from '@/lib/logger';
import { isObjectStoreAvailable } from '@/lib/object-storage/config';
// These imports must remain type-only: disabled runs must not construct Prisma
// or load either archive service.
import type { ObjectDeletionSweepResult } from '@/lib/gcp/object-deletion-sweeper';
import type {
  ArchiveColdTranscriptBodiesResult,
  TranscriptDrainResult,
} from '@/lib/telemetry/transcript-archive-service';

const logger = loggerFor('transcript-archiver');
const DEFAULT_ARCHIVE_SESSION_LIMIT = 128;
const DEFAULT_ARCHIVE_BYTE_LIMIT = 64 * 1024 * 1024;

function positiveInteger(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export interface TranscriptArchiverRunResult {
  disabled: boolean;
  mode: 'archive' | 'rehydrate';
  iterations: number;
  processed: number;
  hasMore: boolean;
  stoppedForDeadline: boolean;
  sessions: number;
  failedSessions: number;
  unreferencedSessions: number;
  claimMs: number;
  slowestClaimMs: number;
  pointerMs: number;
  slowestPointerMs: number;
  gc: ObjectDeletionSweepResult | null;
  error: string | null;
  errorStage: 'drain' | 'gc' | null;
}

interface TranscriptArchiverDependencies {
  archive(options: {
    now: Date;
    limit: number;
    byteLimit: number;
    excludeSessionAnchorIds: readonly number[];
    env: NodeJS.ProcessEnv;
  }): Promise<ArchiveColdTranscriptBodiesResult>;
  rehydrate(options: { limit: number }): Promise<TranscriptDrainResult>;
  gc(): Promise<ObjectDeletionSweepResult>;
}

/**
 * A message-free summary (`Name` or `Name:code`) for the run result's `error`
 * field, which is logged via `...result`: raw drain/GC error messages can echo
 * storage object paths, and these worker logs ship to Datadog.
 */
function safeErrorSummary(error: unknown): string {
  const meta = safeErrorMeta(error);
  return meta.errorCode === undefined
    ? meta.errorName
    : `${meta.errorName}:${meta.errorCode}`;
}

async function defaultDependencies(): Promise<TranscriptArchiverDependencies> {
  const { ensureDatabaseUrl } = await import('../../docker/database-url.mjs');
  ensureDatabaseUrl(process.env, process.env.CANOPY_SECRET_FILES_DIR);
  const [archiveService, gcService] = await Promise.all([
    import('@/lib/telemetry/transcript-archive-service'),
    import('@/lib/telemetry/transcript-archive-gc-service'),
  ]);
  return {
    archive: archiveService.archiveColdTranscriptBodies,
    rehydrate: archiveService.rehydrateTranscriptBodies,
    gc: gcService.runTranscriptArchiveGc,
  };
}

export async function runTranscriptArchiver(
  env: NodeJS.ProcessEnv = process.env,
  clock: () => number = Date.now,
  dependencies?: TranscriptArchiverDependencies,
): Promise<TranscriptArchiverRunResult> {
  const mode =
    env.TRANSCRIPT_ARCHIVE_MODE === 'rehydrate' ? 'rehydrate' : 'archive';
  if (
    env.CANOPY_TRANSCRIPT_ARCHIVE_DISABLED === 'true' ||
    !isObjectStoreAvailable('transcripts', env)
  ) {
    return {
      disabled: true,
      mode,
      iterations: 0,
      processed: 0,
      hasMore: false,
      stoppedForDeadline: false,
      sessions: 0,
      failedSessions: 0,
      unreferencedSessions: 0,
      claimMs: 0,
      slowestClaimMs: 0,
      pointerMs: 0,
      slowestPointerMs: 0,
      gc: null,
      error: null,
      errorStage: null,
    };
  }
  const deps = dependencies ?? (await defaultDependencies());
  const maxIterations = positiveInteger(
    env.TRANSCRIPT_ARCHIVE_MAX_ITERATIONS,
    100,
  );
  const deadlineMs =
    positiveInteger(env.TRANSCRIPT_ARCHIVE_DEADLINE_SECONDS, 150) * 1000;
  const deadlineMarginMs =
    positiveInteger(env.TRANSCRIPT_ARCHIVE_DEADLINE_MARGIN_SECONDS, 10) * 1000;
  const sessionLimit = positiveInteger(
    env.TRANSCRIPT_ARCHIVE_SESSION_LIMIT,
    DEFAULT_ARCHIVE_SESSION_LIMIT,
  );
  const byteLimit = positiveInteger(
    env.TRANSCRIPT_ARCHIVE_BYTE_LIMIT,
    DEFAULT_ARCHIVE_BYTE_LIMIT,
  );
  const startedAt = clock();
  let iterations = 0;
  let processed = 0;
  let hasMore = true;
  let stoppedForDeadline = false;
  let sessions = 0;
  let failedSessions = 0;
  let unreferencedSessions = 0;
  let claimMs = 0;
  let slowestClaimMs = 0;
  let pointerMs = 0;
  let slowestPointerMs = 0;
  let gc: ObjectDeletionSweepResult | null = null;
  let error: string | null = null;
  let errorStage: 'drain' | 'gc' | null = null;
  const excludedSessionAnchorIds = new Set<number>();
  let consecutiveAllFailedBatches = 0;
  try {
    while (hasMore && iterations < maxIterations) {
      if (clock() - startedAt >= deadlineMs - deadlineMarginMs) {
        stoppedForDeadline = true;
        break;
      }
      // Branch on the archive result itself rather than re-deriving the mode:
      // only the archive dependency is declared to return the wider result, so
      // the per-session counters below are type-checked instead of asserted.
      const archiveResult =
        mode === 'rehydrate'
          ? null
          : await deps.archive({
              now: new Date(clock()),
              limit: sessionLimit,
              byteLimit,
              excludeSessionAnchorIds: [...excludedSessionAnchorIds],
              env,
            });
      const result: TranscriptDrainResult =
        archiveResult ?? (await deps.rehydrate({ limit: sessionLimit }));
      iterations += 1;
      processed += result.archived;
      hasMore = result.hasMore;
      if (archiveResult !== null) {
        sessions += archiveResult.sessions;
        failedSessions += archiveResult.failedSessions;
        unreferencedSessions += archiveResult.unreferencedSessions;
        claimMs += archiveResult.claimMs;
        slowestClaimMs = Math.max(slowestClaimMs, archiveResult.claimMs);
        pointerMs += archiveResult.pointerMs;
        slowestPointerMs = Math.max(
          slowestPointerMs,
          archiveResult.slowestPointerMs,
        );
        let newlyExcluded = 0;
        for (const anchorId of archiveResult.failedSessionAnchorIds) {
          if (!excludedSessionAnchorIds.has(anchorId)) {
            excludedSessionAnchorIds.add(anchorId);
            newlyExcluded += 1;
          }
        }
        const allFailed =
          archiveResult.sessions > 0 &&
          archiveResult.failedSessions === archiveResult.sessions;
        if (allFailed) {
          consecutiveAllFailedBatches += 1;
          // One bounded probe skips deterministic poison candidates so a
          // single oldest failure cannot starve valid sessions behind it. A
          // second zero-progress batch stops the run instead of livelocking.
          if (consecutiveAllFailedBatches === 1 && newlyExcluded > 0) {
            hasMore = true;
          }
        } else {
          consecutiveAllFailedBatches = 0;
        }
      }
      logger.info('transcript archive iteration complete', {
        mode,
        iteration: iterations,
        ...result,
      });
    }
  } catch (caught) {
    error = safeErrorSummary(caught);
    errorStage = 'drain';
  }
  if (mode === 'archive') {
    try {
      gc = await deps.gc();
    } catch (caught) {
      if (error === null) {
        error = safeErrorSummary(caught);
        errorStage = 'gc';
      } else {
        logger.error('Transcript archive deletion sweep also failed', {
          ...safeErrorMeta(caught),
        });
      }
    }
  }
  return {
    disabled: false,
    mode,
    iterations,
    processed,
    hasMore,
    stoppedForDeadline,
    sessions,
    failedSessions,
    unreferencedSessions,
    claimMs,
    slowestClaimMs,
    pointerMs,
    slowestPointerMs,
    gc,
    error,
    errorStage,
  };
}

export async function main(
  dependencies?: TranscriptArchiverDependencies,
): Promise<void> {
  const result = await runTranscriptArchiver(
    process.env,
    Date.now,
    dependencies,
  );
  if (
    result.error !== null ||
    (result.processed === 0 && result.failedSessions > 0)
  ) {
    logger.error('transcript archive run complete', { ...result });
    process.exitCode = 1;
  } else if (result.failedSessions > 0) {
    logger.warn('transcript archive run complete', { ...result });
  } else {
    logger.info('transcript archive run complete', { ...result });
  }
  if (!result.disabled) {
    const { prisma } = await import('@/lib/prisma');
    await prisma.$disconnect();
  }
}
