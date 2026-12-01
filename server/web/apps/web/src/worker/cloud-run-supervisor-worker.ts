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
import { CLOUD_RUN_TELEMETRY_EVENTS } from '@/lib/web-core/cloud-run-telemetry';

/**
 * The cloud run supervisor worker (CAN-6619, plan CP-19). Each pass adopts
 * admitted cloud runs, claims the due ones with `FOR UPDATE SKIP LOCKED`
 * leases and steps each through its state machine
 * (`lib/web-core/cloud-run-supervisor.ts`); a run whose runner relay client
 * lives in this process stays claimed by it, and its claim is extended while
 * it does. Same lease and shutdown shape as the memory, digest and routing
 * backtest workers. On shutdown the relay clients close and the held claims
 * lapse at once, so another worker takes the runs over: the runners keep
 * running and reattach, which is routine.
 *
 * Beside it, the retention loop (CAN-6870, plan CP-53) sweeps what cloud
 * runs leave behind on its own slower cadence
 * (`lib/web-core/cloud-run-retention.ts`): records past their retention,
 * checkpoints of ended runs, and orphaned lease epochs, runner credentials
 * and staging, never a live run's.
 *
 * And the hooks loop (CAN-6882, plan CP-48) starts the cloud worktree hook
 * firings whose turn came (`lib/web-core/cloud-hooks.ts`): a workflow that
 * waited for the worktree's runs to end, or a start that failed and retries.
 *
 * And the schedules loop (CAN-6914, plan CP-46) fires the cloud workflow
 * schedules that are due and starts their firings
 * (`lib/web-core/cloud-schedules.ts`), with every desktop closed.
 *
 * And the telemetry loop (CAN-6918, plan CP-54) writes, each minute, this
 * worker's loop metrics and runner heartbeats and the supervision census
 * (`lib/web-core/cloud-run-telemetry.ts`), which production's log-based
 * metrics and alerts read.
 */

const HEARTBEAT_FILE = '/tmp/heartbeat';
const HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;

export interface CloudRunSupervisorWorkerDependencies {
  tick(workerId: string): Promise<number>;
  /** Extends the claims of the runs this worker holds; returns how many. */
  extendHeld(workerId: string): Promise<number>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

/** Sleeps until the timer or the signal, leaving no listener behind. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * The retention loop: one sweep, then the sweep interval, until shutdown. A
 * sweep that fails is logged and the next one tries again.
 */
export async function runCloudRunRetentionLoop(input: {
  signal: AbortSignal;
  intervalMs: number;
  logger: WebLogger;
  sweep(): Promise<Record<string, number>>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}): Promise<void> {
  const { signal, logger } = input;
  while (!signal.aborted) {
    try {
      const swept = await input.sweep();
      if (Object.values(swept).some((count) => count > 0))
        logger.info('cloud_run_retention.swept', swept);
    } catch (error) {
      logger.error('cloud_run_retention.loop_error', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    await input.sleep(input.intervalMs, signal);
  }
}

interface DrainLoopInput {
  signal: AbortSignal;
  intervalMs: number;
  logger: WebLogger;
  drain(): Promise<Record<string, number>>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

/** One drain, then the interval, until shutdown; a failed drain is logged. */
async function runDrainLoop(
  input: DrainLoopInput,
  events: string,
): Promise<void> {
  const { signal, logger } = input;
  while (!signal.aborted) {
    try {
      const drained = await input.drain();
      if (Object.values(drained).some((count) => count > 0))
        logger.info(`${events}.drained`, drained);
    } catch (error) {
      logger.error(`${events}.loop_error`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    await input.sleep(input.intervalMs, signal);
  }
}

/**
 * The hooks loop: one drain, then the drain interval, until shutdown. A
 * drain that fails is logged and the next one tries again.
 */
export function runCloudHookLoop(input: DrainLoopInput): Promise<void> {
  return runDrainLoop(input, 'cloud_hooks');
}

/**
 * The schedules loop (CAN-6914): one tick and drain, then the tick
 * interval, until shutdown. One that fails is logged and the next one tries
 * again.
 */
export function runCloudScheduleLoop(input: DrainLoopInput): Promise<void> {
  return runDrainLoop(input, 'cloud_schedules');
}

/**
 * The telemetry loop (CAN-6918): one report, then the interval, until
 * shutdown. A report that throws is logged and the next one tries again.
 */
export async function runCloudRunTelemetryLoop(input: {
  signal: AbortSignal;
  intervalMs: number;
  logger: WebLogger;
  report(): Promise<void>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}): Promise<void> {
  const { signal, logger } = input;
  while (!signal.aborted) {
    // The first report waits an interval: a window shorter than that would
    // read as a quiet minute.
    await input.sleep(input.intervalMs, signal);
    if (signal.aborted) return;
    try {
      await input.report();
    } catch (error) {
      logger.warn(CLOUD_RUN_TELEMETRY_EVENTS.telemetryLoopError, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** The supervisor loop: one pass, then a short sleep, until shutdown. */
export async function runCloudRunSupervisorLoop(input: {
  workerId: string;
  signal: AbortSignal;
  pollIntervalMs: number;
  /** How often held claims are extended; a third of the claim TTL. */
  extendIntervalMs: number;
  logger: WebLogger;
  deps: CloudRunSupervisorWorkerDependencies;
  now?: () => number;
}): Promise<void> {
  const { deps, signal, logger } = input;
  const now = input.now ?? ((): number => Date.now());
  let extendedAt = now();
  while (!signal.aborted) {
    try {
      await deps.tick(input.workerId);
      if (now() - extendedAt >= input.extendIntervalMs) {
        extendedAt = now();
        await deps.extendHeld(input.workerId);
      }
    } catch (error) {
      logger.error('cloud_run_supervisor.loop_error', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    await deps.sleep(input.pollIntervalMs, signal);
  }
}

export async function runCloudRunSupervisorWorker(): Promise<void> {
  const logger = loggerFor('cloud-run-supervisor');
  const workerId = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  let loop: Promise<void> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let closeRunners: () => void = () => undefined;
  let drainSteps: () => Promise<void> = async () => undefined;
  let lapseHeld: () => Promise<void> = async () => undefined;
  const shutdown = createWorkerShutdown({
    logger,
    eventPrefix: 'cloud_run_supervisor.shutdown',
    drainMs: readDurationMs(
      process.env,
      'CLOUD_RUN_SUPERVISOR_SHUTDOWN_DRAIN_MS',
      30_000,
    ),
    cleanupMs: readDurationMs(
      process.env,
      'CLOUD_RUN_SUPERVISOR_SHUTDOWN_CLEANUP_MS',
      5_000,
    ),
    stopAccepting: () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
    },
    // The loop stops at the signal; steps still running finish first.
    drain: () =>
      loop === undefined ? undefined : loop.then(() => drainSteps()),
    inFlight: () => ({ workerId }),
    cleanup: {
      // The held claims are let go before the database disconnects: the
      // cleanup steps run side by side, and a write after the pool ends
      // would leave the runs locked for a whole claim TTL.
      database: async () => {
        closeRunners();
        await lapseHeld().catch(() => undefined);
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
      logger.error('cloud run supervisor heartbeat file write failed', {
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
    const composition =
      await import('@/lib/web-core/cloud-run-supervisor-composition');
    const composed = composition.composeCloudRunSupervisor(workerId);
    closeRunners = composed.closeRunners;
    drainSteps = composed.drain;
    lapseHeld = composed.lapseHeld;
    const supervising = runCloudRunSupervisorLoop({
      workerId,
      signal: shutdown.signal,
      pollIntervalMs: readDurationMs(
        process.env,
        'CLOUD_RUN_SUPERVISOR_POLL_MS',
        DEFAULT_POLL_INTERVAL_MS,
      ),
      extendIntervalMs: Math.floor(composed.claimTtlMs / 3),
      logger,
      deps: {
        tick: composed.tick,
        extendHeld: composed.extendHeld,
        sleep: abortableSleep,
      },
    });
    const retaining = runCloudRunRetentionLoop({
      signal: shutdown.signal,
      intervalMs: composed.retentionIntervalMs,
      logger,
      sweep: composed.sweep,
      sleep: abortableSleep,
    });
    const hooking = runCloudHookLoop({
      signal: shutdown.signal,
      intervalMs: composed.hooksIntervalMs,
      logger,
      drain: composed.drainHooks,
      sleep: abortableSleep,
    });
    const scheduling = runCloudScheduleLoop({
      signal: shutdown.signal,
      intervalMs: composed.schedulesIntervalMs,
      logger,
      drain: composed.tickSchedules,
      sleep: abortableSleep,
    });
    const reporting = runCloudRunTelemetryLoop({
      signal: shutdown.signal,
      intervalMs: composed.telemetryIntervalMs,
      logger,
      report: composed.report,
      sleep: abortableSleep,
    });
    loop = Promise.all([
      supervising,
      retaining,
      hooking,
      scheduling,
      reporting,
    ]).then(() => undefined);
    await loop;
  } catch (error) {
    await shutdown.run(error);
    throw error;
  } finally {
    await shutdown.run();
  }
}

if (process.env.NODE_ENV !== 'test') {
  installWorkerProcessHandlers(loggerFor('cloud-run-supervisor'));
  void runCloudRunSupervisorWorker().catch((error: unknown) => {
    loggerFor('cloud-run-supervisor').error(
      'cloud run supervisor stopped',
      safeErrorMeta(error),
    );
    process.exitCode = 1;
  });
}
