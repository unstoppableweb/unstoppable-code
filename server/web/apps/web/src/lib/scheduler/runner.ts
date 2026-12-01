/**
 * Runs a schedule plan in-process (CAN-7962). See docs/web-scheduled-jobs.md.
 *
 * - One timer per job, armed for its next slot and capped at an hour; a timer
 *   that wakes before its slot re-arms, which covers long waits and clock
 *   changes. A slot that fires re-arms at once, then starts the run.
 * - A slot fires at most once: the next slot is always after the last fired
 *   one, so a clock that steps back cannot repeat it. Nothing runs at
 *   startup, and missed slots are not replayed.
 * - Jobs run concurrently, but a job never overlaps itself: a slot that
 *   arrives while it runs is skipped. The first skip is logged and the count
 *   is reported when the run settles.
 * - Each run takes the job's lock first, and skips the slot when another
 *   holder has it or the lock is unavailable. At its timeout the run's signal
 *   aborts and the overrun is logged; it stays running, with its lock held,
 *   until its promise settles. The lock is released however the run ends.
 * - Failures are logged by job, duration and a fixed reason, with error names
 *   and codes only, and never stop the scheduler.
 */
import { safeErrorMeta } from '@canopy/backend-logging';
import { nextCronSlot } from '@/lib/web-core/pipeline-schedule-clock';
import type { ScheduledJobLoader } from './jobs';
import type { PlannedJob } from './plan';

/** The longest a job timer sleeps before checking its slot again. */
export const MAX_TIMER_DELAY_MS = 60 * 60 * 1000;

export interface SchedulerLogger {
  info(event: string, data: Record<string, unknown>): void;
  warn(event: string, data: Record<string, unknown>): void;
  error(event: string, data: Record<string, unknown>): void;
}

export type SchedulerTimer = ReturnType<typeof setTimeout>;

export interface SchedulerTimers {
  setTimeout(callback: () => void, delayMs: number): SchedulerTimer;
  clearTimeout(timer: SchedulerTimer): void;
}

export type SchedulerLockAttempt =
  | { status: 'acquired'; release(): Promise<void> }
  | { status: 'held' }
  | { status: 'unavailable'; error: unknown };

/** Per-job mutual exclusion across scheduler processes. */
export interface SchedulerLockPort {
  tryAcquire(jobId: string): Promise<SchedulerLockAttempt>;
}

export interface SchedulerOptions {
  jobs: readonly PlannedJob[];
  loaders: Readonly<Partial<Record<string, ScheduledJobLoader>>>;
  lock: SchedulerLockPort;
  logger: SchedulerLogger;
  /** Epoch milliseconds. */
  now?: () => number;
  timers?: SchedulerTimers;
}

export interface Scheduler {
  /** Arms every job for its first slot. Runs nothing. */
  start(): void;
  /** Clears the timers and aborts running jobs; nothing starts after it. */
  stop(): void;
  /** Resolves when no job is running. */
  idle(): Promise<void>;
  runningJobs(): string[];
}

export class SchedulerConfigurationError extends Error {
  override readonly name = 'SchedulerConfigurationError';
  constructor(readonly jobId: string) {
    super(`Scheduled job ${jobId} has no runner`);
  }
}

interface JobState {
  readonly job: PlannedJob;
  readonly loader: ScheduledJobLoader;
  timer: SchedulerTimer | undefined;
  lastFiredAt: number | null;
  lastKey: string | null;
  run: Promise<void> | undefined;
  controller: AbortController | undefined;
  skipped: number;
}

/** Error names and codes, never the message. */
function errorMeta(error: unknown): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(safeErrorMeta(error)).filter(([name]) => name !== 'stack'),
  );
}

export function createScheduler(options: SchedulerOptions): Scheduler {
  const now = options.now ?? ((): number => Date.now());
  const timers: SchedulerTimers = options.timers ?? {
    setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimeout: (timer) => clearTimeout(timer),
  };
  const { lock, logger } = options;
  const states: JobState[] = options.jobs.map((job) => {
    const loader = options.loaders[job.id];
    if (loader === undefined) throw new SchedulerConfigurationError(job.id);
    return {
      job,
      loader,
      timer: undefined,
      lastFiredAt: null,
      lastKey: null,
      run: undefined,
      controller: undefined,
      skipped: 0,
    };
  });
  let started = false;
  let stopped = false;

  const arm = (state: JobState): void => {
    if (stopped) return;
    const current = now();
    const after = Math.max(current, state.lastFiredAt ?? current);
    let slot = nextCronSlot(
      state.job.schedule,
      state.job.timeZone,
      new Date(after),
    );
    if (slot !== null && slot.key === state.lastKey) {
      slot = nextCronSlot(state.job.schedule, state.job.timeZone, slot.at);
    }
    if (slot === null) {
      logger.error('scheduler.job_unarmed', { job: state.job.id });
      return;
    }
    const due = slot;
    const delay = Math.min(
      MAX_TIMER_DELAY_MS,
      Math.max(0, due.at.getTime() - current),
    );
    state.timer = timers.setTimeout(() => wake(state, due), delay);
  };

  const wake = (state: JobState, slot: { key: string; at: Date }): void => {
    state.timer = undefined;
    if (stopped) return;
    if (now() < slot.at.getTime()) {
      arm(state);
      return;
    }
    state.lastKey = slot.key;
    state.lastFiredAt = slot.at.getTime();
    arm(state);
    fire(state, slot.key);
  };

  const fire = (state: JobState, slot: string): void => {
    if (state.run !== undefined) {
      state.skipped += 1;
      if (state.skipped === 1) {
        logger.warn('scheduler.job_overlap_skipped', {
          job: state.job.id,
          slot,
        });
      }
      return;
    }
    state.run = execute(state, slot).then(() => {
      state.run = undefined;
      if (state.skipped > 0) {
        logger.warn('scheduler.job_overlap_settled', {
          job: state.job.id,
          skippedSlots: state.skipped,
        });
        state.skipped = 0;
      }
    });
  };

  const execute = async (state: JobState, slot: string): Promise<void> => {
    const { job } = state;
    let attempt: SchedulerLockAttempt;
    try {
      attempt = await lock.tryAcquire(job.id);
    } catch (error) {
      attempt = { status: 'unavailable', error };
    }
    if (attempt.status === 'held') {
      logger.info('scheduler.job_lock_held', { job: job.id, slot });
      return;
    }
    if (attempt.status === 'unavailable') {
      logger.warn('scheduler.lock_unavailable', {
        job: job.id,
        slot,
        ...errorMeta(attempt.error),
      });
      return;
    }
    if (stopped) {
      // Stopped while the lock was being taken: give it back unused.
      await attempt.release().catch((error: unknown) => {
        logger.warn('scheduler.lock_release_failed', {
          job: job.id,
          ...errorMeta(error),
        });
      });
      return;
    }
    const startedAt = now();
    const timeoutMs = job.timeoutSeconds * 1000;
    const controller = new AbortController();
    state.controller = controller;
    const durationMs = (): number => Math.max(0, now() - startedAt);
    const deadline = timers.setTimeout(() => {
      controller.abort();
      logger.warn('scheduler.job_overran', {
        job: job.id,
        slot,
        timeoutSeconds: job.timeoutSeconds,
        durationMs: durationMs(),
      });
    }, timeoutMs);
    logger.info('scheduler.job_started', { job: job.id, slot });
    let loaded = false;
    try {
      const runner = await state.loader();
      loaded = true;
      const outcome = await runner({
        signal: controller.signal,
        deadlineAt: startedAt + timeoutMs,
        now,
      });
      if (outcome.ok) {
        logger.info('scheduler.job_succeeded', {
          job: job.id,
          slot,
          durationMs: durationMs(),
          summary: outcome.summary,
        });
      } else {
        logger.error('scheduler.job_failed', {
          job: job.id,
          slot,
          durationMs: durationMs(),
          reason: outcome.reason,
        });
      }
    } catch (error) {
      logger.error('scheduler.job_failed', {
        job: job.id,
        slot,
        durationMs: durationMs(),
        reason: loaded ? 'threw' : 'loader_failed',
        ...errorMeta(error),
      });
    } finally {
      timers.clearTimeout(deadline);
      state.controller = undefined;
      try {
        await attempt.release();
      } catch (error) {
        logger.warn('scheduler.lock_release_failed', {
          job: job.id,
          ...errorMeta(error),
        });
      }
    }
  };

  return {
    start(): void {
      if (started || stopped) return;
      started = true;
      for (const state of states) arm(state);
    },
    stop(): void {
      stopped = true;
      for (const state of states) {
        if (state.timer !== undefined) timers.clearTimeout(state.timer);
        state.timer = undefined;
        if (
          state.controller !== undefined &&
          !state.controller.signal.aborted
        ) {
          logger.info('scheduler.job_aborted', {
            job: state.job.id,
            reason: 'shutdown',
          });
          state.controller.abort();
        }
      }
    },
    async idle(): Promise<void> {
      for (;;) {
        const runs = states.flatMap((state) =>
          state.run === undefined ? [] : [state.run],
        );
        if (runs.length === 0) return;
        await Promise.all(runs);
      }
    },
    runningJobs(): string[] {
      return states
        .filter((state) => state.run !== undefined)
        .map((state) => state.job.id);
    },
  };
}
