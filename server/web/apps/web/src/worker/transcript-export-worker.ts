import { safeErrorMeta } from '@canopy/backend-logging';
import { loggerFor } from '@/lib/logger';
import { isObjectStoreAvailable } from '@/lib/object-storage/config';
import type {
  ExportWorkerDependencies,
  ProcessOutcome,
  SweepResult,
} from '@/lib/org-transcripts/export-worker-service';

const logger = loggerFor('transcript-export-worker');
const RUN_BUDGET_MS = 10 * 60_000;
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
  orphanSweep?: boolean;
  runBudgetMs?: number;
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
