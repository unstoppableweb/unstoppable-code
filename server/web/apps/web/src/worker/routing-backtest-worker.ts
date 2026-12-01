import { safeErrorMeta } from '@canopy/backend-logging';
import { writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  createWorkerShutdown,
  installWorkerProcessHandlers,
  readDurationMs,
} from './shutdown';
import { loggerFor, type WebLogger } from '@/lib/logger';

/**
 * Automatic model routing backtest worker. Claims queued runs, replays them
 * through the routing evaluator with bounded concurrency, and heartbeats the
 * run row. A run whose heartbeat goes stale (crash, eviction mid-deploy) is
 * returned to the queue by any worker's reclaim sweep and resumed from the
 * turn rows already written. Same lease/shutdown shape as the memory and
 * digest workers.
 */

const HEARTBEAT_FILE = '/tmp/heartbeat';
const HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;

export interface RoutingBacktestWorkerDependencies {
  reclaim(): Promise<{ requeued: number; failed: number }>;
  claim(workerId: string): Promise<number | null>;
  run(
    id: number,
    options: { workerId: string; signal: AbortSignal },
  ): Promise<'succeeded' | 'failed' | 'released'>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/**
 * The claim loop. Runs one backtest at a time per process; a single run
 * already fans out to many concurrent evaluator calls.
 */
export async function runRoutingBacktestLoop(input: {
  workerId: string;
  signal: AbortSignal;
  pollIntervalMs: number;
  logger: WebLogger;
  deps: RoutingBacktestWorkerDependencies;
  onRunStateChange?: (id: number | null) => void;
}): Promise<void> {
  const { deps, signal, logger } = input;
  while (!signal.aborted) {
    try {
      const reclaimed = await deps.reclaim();
      if (reclaimed.requeued > 0 || reclaimed.failed > 0) {
        logger.info('model_routing_backtest.reclaimed', reclaimed);
      }
      const id = await deps.claim(input.workerId);
      if (id === null) {
        await deps.sleep(input.pollIntervalMs, signal);
        continue;
      }
      input.onRunStateChange?.(id);
      try {
        const outcome = await deps.run(id, {
          workerId: input.workerId,
          signal,
        });
        logger.info('model_routing_backtest.run_finished', { id, outcome });
      } finally {
        input.onRunStateChange?.(null);
      }
    } catch (error) {
      logger.error('model_routing_backtest.loop_error', {
        error: error instanceof Error ? error.message : String(error),
      });
      await deps.sleep(input.pollIntervalMs, signal);
    }
  }
}

export async function runRoutingBacktestWorker(): Promise<void> {
  const logger = loggerFor('routing-backtest-worker');
  const workerId = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  let activeRunId: number | null = null;
  let loop: Promise<void> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  const shutdown = createWorkerShutdown({
    logger,
    eventPrefix: 'routing_backtest.shutdown',
    drainMs: readDurationMs(
      process.env,
      'ROUTING_BACKTEST_WORKER_SHUTDOWN_DRAIN_MS',
      30_000,
    ),
    cleanupMs: readDurationMs(
      process.env,
      'ROUTING_BACKTEST_WORKER_SHUTDOWN_CLEANUP_MS',
      5_000,
    ),
    stopAccepting: () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
    },
    // The shutdown signal aborts the active run, which releases its lease back
    // to the queue; draining waits for that release to land.
    drain: () => loop,
    inFlight: () => ({ activeRunId }),
    cleanup: {
      database: async () => {
        const { prisma } = await import('@/lib/prisma');
        await prisma.$disconnect();
      },
      launchdarkly: async () => {
        const { closeLaunchDarklyServerClient } =
          await import('@/lib/feature-flags/server');
        await closeLaunchDarklyServerClient();
      },
    },
  });
  process.on('SIGINT', () => shutdown.onSignal('SIGINT'));
  process.on('SIGTERM', () => shutdown.onSignal('SIGTERM'));
  const writeHeartbeat = (): Promise<void> =>
    writeFile(HEARTBEAT_FILE, `${Date.now()}\n`).catch((error: unknown) =>
      logger.error('routing backtest heartbeat file write failed', {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  try {
    const { ensureDatabaseUrl } = await import('../../docker/database-url.mjs');
    ensureDatabaseUrl(process.env, process.env.CANOPY_SECRET_FILES_DIR);
    await writeHeartbeat();
    if (shutdown.signal.aborted) return;
    heartbeatTimer = setInterval(() => {
      void writeHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref();
    const service =
      await import('@/lib/model-routing/routing-backtest-service');
    loop = runRoutingBacktestLoop({
      workerId,
      signal: shutdown.signal,
      pollIntervalMs: readDurationMs(
        process.env,
        'ROUTING_BACKTEST_WORKER_POLL_MS',
        DEFAULT_POLL_INTERVAL_MS,
      ),
      logger,
      deps: {
        reclaim: () => service.reclaimStaleRoutingBacktests(),
        claim: (id) => service.claimRoutingBacktest(id),
        run: (id, options) => service.runRoutingBacktest(id, options),
        sleep: abortableSleep,
      },
      onRunStateChange: (id) => {
        activeRunId = id;
      },
    });
    await loop;
  } catch (error) {
    await shutdown.run(error);
    throw error;
  } finally {
    await shutdown.run();
  }
}

if (process.env.NODE_ENV !== 'test') {
  installWorkerProcessHandlers(loggerFor('routing-backtest-worker'));
  void runRoutingBacktestWorker().catch((error: unknown) => {
    loggerFor('routing-backtest-worker').error(
      'routing backtest worker stopped',
      safeErrorMeta(error),
    );
    process.exitCode = 1;
  });
}
