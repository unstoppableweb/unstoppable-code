import { safeErrorMeta } from '@canopy/backend-logging';
import { loggerFor } from '@/lib/logger';
import { isObjectStoreAvailable } from '@/lib/object-storage/config';
// Type-only: an unconfigured or disabled run must not load the export services.
import type {
  ExportWorkerDependencies,
  ProcessOutcome,
  SweepResult,
} from '@/lib/org-transcripts/export-worker-service';

/**
 * Organization transcript export worker (docs/organization-transcripts.md).
 * A Kubernetes CronJob runs it every 2 minutes with `concurrencyPolicy:
 * Forbid`. Each run sweeps expired and deleted exports, then claims exports
 * one after another, starting none after the run budget.
 *
 * Switches: no transcript store (`isObjectStoreAvailable('transcripts')`:
 * `GCS_TRANSCRIPT_ARCHIVE_BUCKET` on GCS, `CANOPY_STORAGE_TRANSCRIPTS_ENABLED`
 * on local and S3) returns at once;
 * `CANOPY_ORG_TRANSCRIPT_EXPORT_DISABLED=true` claims nothing but still
 * sweeps, so expiry and deletion continue during an incident.
 */

const logger = loggerFor('transcript-export-worker');
/** Start no new export after this long. */
const RUN_BUDGET_MS = 10 * 60_000;
/**
 * Every export's deadline ends by this point of the run, so its cleanup
 * (deleting the partial object, recording the outcome) finishes well inside
 * the CronJob's `activeDeadlineSeconds` (3600). Without the cap, the run
 * budget plus the 50-minute export deadline would reach exactly 60 minutes.
 */
const RUN_DEADLINE_MS = 55 * 60_000;

export interface TranscriptExportWorkerRunResult {
  configured: boolean;
  disabled: boolean;
  sweep: SweepResult | null;
  outcomes: ProcessOutcome[];
  reclaimedFailures: number;
  oldestQueuedAgeMs: number | null;
  error: string | null;
}

export interface TranscriptExportWorkerOptions {
  dependencies?: Partial<ExportWorkerDependencies>;
  /** Overrides the at-most-hourly orphan sweep gate. */
  orphanSweep?: boolean;
  runBudgetMs?: number;
  /** Stops claiming and puts the running export back (SIGTERM). */
  stop?: AbortSignal;
}

function safeErrorSummary(error: unknown): string {
  const meta = safeErrorMeta(error);
  return meta.errorCode === undefined
    ? meta.errorName
    : `${meta.errorName}:${meta.errorCode}`;
}

export async function runTranscriptExportWorker(
  env: NodeJS.ProcessEnv,
  clock: () => number,
  options: TranscriptExportWorkerOptions = {},
): Promise<TranscriptExportWorkerRunResult> {
  const result: TranscriptExportWorkerRunResult = {
    configured: isObjectStoreAvailable('transcripts', env),
    disabled: env.CANOPY_ORG_TRANSCRIPT_EXPORT_DISABLED === 'true',
    sweep: null,
    outcomes: [],
    reclaimedFailures: 0,
    oldestQueuedAgeMs: null,
    error: null,
  };
  if (!result.configured) return result;

  const service = await import('@/lib/org-transcripts/export-worker-service');
  const deps: ExportWorkerDependencies = {
    ...service.defaultExportWorkerDependencies(env),
    ...options.dependencies,
  };
  const started = clock();
  try {
    const now = new Date(started);
    // At most once an hour: the schedule runs every 2 minutes.
    const orphanSweep = options.orphanSweep ?? now.getUTCMinutes() < 2;
    result.sweep = await service.sweepExports(now, deps, { orphanSweep });
    result.oldestQueuedAgeMs = await service.oldestQueuedAgeMs(now);
    if (result.disabled) return result;

    const runId = service.newExportRunId();
    const budget = options.runBudgetMs ?? RUN_BUDGET_MS;
    while (clock() - started < budget && options.stop?.aborted !== true) {
      const claimAt = new Date(clock());
      const failed = await service.reclaimStaleExports(claimAt);
      result.reclaimedFailures += failed.length;
      await service.notifyReclaimedFailures(deps, failed);
      const claimed = await service.claimNextExport(claimAt, runId);
      if (claimed === null) break;
      const outcome = await service.processClaimedExport(
        claimed,
        runId,
        {
          ...deps,
          deadlineMs: Math.min(
            deps.deadlineMs,
            RUN_DEADLINE_MS - (clock() - started),
          ),
          ...(options.stop === undefined ? {} : { stop: options.stop }),
        },
        clock,
      );
      result.outcomes.push(outcome);
      if (outcome === 'lease_lost' || outcome === 'released') break;
    }
  } catch (caught) {
    result.error = safeErrorSummary(caught);
  }
  return result;
}

export async function main(
  options?: TranscriptExportWorkerOptions,
): Promise<void> {
  // The node autoscaler and evictions stop the pod with SIGTERM. Handling it
  // keeps the process up long enough to put the running export back.
  const stopping = new AbortController();
  const stop = (signal: NodeJS.Signals) => {
    logger.warn('Transcript export worker stopping', { signal });
    stopping.abort();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const result = await runTranscriptExportWorker(process.env, Date.now, {
    ...options,
    stop: stopping.signal,
  });
  if (result.error !== null) {
    logger.error('transcript export run complete', { ...result });
    process.exitCode = 1;
  } else {
    logger.info('transcript export run complete', { ...result });
  }
  if (result.configured) {
    const { prisma } = await import('@/lib/prisma');
    await prisma.$disconnect();
  }
}
