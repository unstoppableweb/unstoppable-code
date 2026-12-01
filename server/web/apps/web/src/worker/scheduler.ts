/**
 * The self-host scheduler (CAN-7962): `node dist/scheduler.js` runs the
 * public scheduled jobs in-process, on the manifest's schedules or the
 * `CANOPY_SCHEDULE_<JOB>` overrides. Hosted deployments run the same jobs as
 * Helm CronJobs, so it refuses to start under the hosted profile. See
 * docs/web-scheduled-jobs.md.
 *
 * Built by `build:worker:scheduler`; the scheduler bundle golden
 * (`docker/scheduler-bundle.test.mjs`) loads every module it and its jobs
 * import, as the image ships them.
 */
import { safeErrorMeta } from '@canopy/backend-logging';
import { writeFile } from 'node:fs/promises';
import { assertBootEnv, BootEnvError } from '@/lib/config/boot-check';
import { parseProfile } from '@/lib/config/env';
import { PROFILE_SETTING } from '@/lib/config/env-schema';
import { loggerFor } from '@/lib/logger';
import {
  loadScheduleFeatureProbes,
  resolveScheduleFeatures,
} from '@/lib/scheduler/features';
import { SCHEDULED_JOBS } from '@/lib/scheduler/jobs';
import { createPgSchedulerLock } from '@/lib/scheduler/pg-lock';
import { resolveSchedulePlan, type SchedulePlan } from '@/lib/scheduler/plan';
import { createScheduler } from '@/lib/scheduler/runner';
import { SCHEDULES } from '@/lib/scheduler/schedules';
import { createWorkerShutdown, installWorkerProcessHandlers } from './shutdown';

const HEARTBEAT_FILE = '/tmp/heartbeat';
const HEARTBEAT_INTERVAL_MS = 30_000;
/** Fixed, so no setting is needed: running jobs get 30s, cleanup 5s. */
const SHUTDOWN_DRAIN_MS = 30_000;
const SHUTDOWN_CLEANUP_MS = 5_000;
const LAUNCH_DARKLY_READY_TIMEOUT_MS = 5_000;

const logger = loggerFor('scheduler');

/** A startup problem already reported to the operator. */
class SchedulerStartupError extends Error {
  override readonly name = 'SchedulerStartupError';
}

function report(line: string): void {
  process.stderr.write(`[scheduler] ${line}\n`);
}

function withTimeout(task: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    task,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function logPlan(plan: SchedulePlan): void {
  for (const job of plan.jobs) {
    logger.info('scheduler.job_registered', {
      job: job.id,
      schedule: job.schedule,
      timeZone: job.timeZone,
      source: job.source,
      timeoutSeconds: job.timeoutSeconds,
      ...(job.drain === null ? {} : { drain: job.drain }),
    });
  }
  for (const job of plan.skipped) {
    logger.info('scheduler.job_skipped', {
      job: job.id,
      reason: job.reason,
      ...(job.feature === null ? {} : { feature: job.feature }),
    });
  }
  for (const warning of plan.warnings) {
    logger.warn('scheduler.schedule_ignored', {
      setting: warning.setting,
      job: warning.job,
      feature: warning.feature,
      reason: 'feature_not_configured',
    });
  }
  logger.info('scheduler.plan', {
    registered: plan.jobs.map((job) => job.id),
    skipped: plan.skipped.map((job) => job.id),
  });
}

/** Steps 1–4: the environment, the profile, the boot check and the plan. */
async function resolveStartupPlan(
  env: NodeJS.ProcessEnv,
): Promise<SchedulePlan> {
  const { ensureDatabaseUrl } = await import('../../docker/database-url.mjs');
  ensureDatabaseUrl(env, env.CANOPY_SECRET_FILES_DIR);
  // Before the boot check, so a hosted environment gets this message rather
  // than a list of missing settings. An unknown profile falls through to the
  // boot check, which names it.
  if (parseProfile(env) === 'hosted') {
    report(
      `refusing to start: the scheduler runs only when ${PROFILE_SETTING}=selfhost. Hosted deployments run scheduled jobs as Helm CronJobs.`,
    );
    throw new SchedulerStartupError('hosted profile');
  }
  try {
    assertBootEnv(env);
  } catch (error) {
    if (error instanceof BootEnvError) {
      report(error.message);
      throw new SchedulerStartupError('invalid configuration');
    }
    throw error;
  }
  const features = resolveScheduleFeatures(
    env,
    await loadScheduleFeatureProbes(),
  );
  const result = resolveSchedulePlan(SCHEDULES, env, features);
  if (!result.ok) {
    report('invalid schedule configuration:');
    for (const error of result.errors) {
      report(`  - ${error.setting} ${error.reason}`);
    }
    report('See docs/web-scheduled-jobs.md.');
    logger.error('scheduler.configuration_invalid', {
      settings: result.errors.map((error) => error.setting),
    });
    throw new SchedulerStartupError('invalid schedule configuration');
  }
  return result.plan;
}

export async function runScheduler(): Promise<void> {
  const env = process.env;
  const plan = await resolveStartupPlan(env);

  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let launchDarklyLoaded = false;
  const lock = createPgSchedulerLock({
    connectionString: env.DATABASE_URL ?? '',
    logger,
  });
  const scheduler = createScheduler({
    jobs: plan.jobs,
    loaders: SCHEDULED_JOBS,
    lock,
    logger,
  });

  const shutdown = createWorkerShutdown({
    logger,
    eventPrefix: 'scheduler.shutdown',
    drainMs: SHUTDOWN_DRAIN_MS,
    cleanupMs: SHUTDOWN_CLEANUP_MS,
    stopAccepting: () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
      scheduler.stop();
    },
    drain: () => scheduler.idle(),
    inFlight: () => ({ runningJobs: scheduler.runningJobs() }),
    cleanup: {
      lock: () => lock.close(),
      database: async () => {
        const { prisma } = await import('@/lib/prisma');
        await prisma.$disconnect();
      },
      launchDarkly: async () => {
        if (!launchDarklyLoaded) return;
        const { closeLaunchDarklyServerClient } =
          await import('@/lib/feature-flags/server');
        await closeLaunchDarklyServerClient();
      },
    },
  });
  const onInt = (): void => shutdown.onSignal('SIGINT');
  const onTerm = (): void => shutdown.onSignal('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);

  const writeHeartbeat = (): Promise<void> =>
    writeFile(HEARTBEAT_FILE, `${Date.now()}\n`).catch((error: unknown) => {
      logger.error('scheduler.heartbeat_failed', safeErrorMeta(error));
    });

  try {
    // Jobs evaluate flags; don't judge the first runs against defaults.
    const flags = await import('@/lib/feature-flags/server');
    if (flags.isLaunchDarklyConfigured()) {
      launchDarklyLoaded = true;
      await withTimeout(
        flags.readyLaunchDarklyServerClient(),
        LAUNCH_DARKLY_READY_TIMEOUT_MS,
      );
    }
    if (shutdown.signal.aborted) return;
    logPlan(plan);
    await lock.connect();
    if (shutdown.signal.aborted) return;
    scheduler.start();
    await writeHeartbeat();
    // Ref'd: while every job waits for its slot, this keeps the process up.
    // It shows the process is alive, not that jobs succeed.
    heartbeatTimer = setInterval(() => {
      void writeHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);
    logger.info('scheduler.started', { jobs: plan.jobs.length });

    await new Promise<void>((resolve) => {
      if (shutdown.signal.aborted) resolve();
      else
        shutdown.signal.addEventListener('abort', () => resolve(), {
          once: true,
        });
    });
  } catch (error) {
    await shutdown.run(error);
    throw error;
  } finally {
    await shutdown.run();
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }
}

if (process.env.NODE_ENV !== 'test') {
  installWorkerProcessHandlers(logger);
  void runScheduler().catch((error: unknown) => {
    if (!(error instanceof SchedulerStartupError)) {
      logger.error('scheduler.stopped', safeErrorMeta(error));
    }
    process.exitCode = 1;
  });
}
