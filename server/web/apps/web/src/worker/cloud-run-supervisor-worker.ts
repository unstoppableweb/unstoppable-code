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

const HEARTBEAT_FILE = '/tmp/heartbeat';
const HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;

export interface CloudRunSupervisorWorkerDependencies {
  tick(workerId: string): Promise<number>;
  extendHeld(workerId: string): Promise<number>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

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

export function runCloudHookLoop(input: DrainLoopInput): Promise<void> {
  return runDrainLoop(input, 'cloud_hooks');
}

export function runCloudScheduleLoop(input: DrainLoopInput): Promise<void> {
  return runDrainLoop(input, 'cloud_schedules');
}

export async function runCloudRunTelemetryLoop(input: {
  signal: AbortSignal;
  intervalMs: number;
  logger: WebLogger;
  report(): Promise<void>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}): Promise<void> {
  const { signal, logger } = input;
  while (!signal.aborted) {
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

export async function runCloudRunSupervisorLoop(input: {
  workerId: string;
  signal: AbortSignal;
  pollIntervalMs: number;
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
    drain: () =>
      loop === undefined ? undefined : loop.then(() => drainSteps()),
    inFlight: () => ({ workerId }),
    cleanup: {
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
