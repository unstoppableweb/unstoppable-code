import {
  AutomationStateCommitSchema,
  type AutomationStateResult,
  type CoreAutomationRunRecord,
} from '@canopy/protocol/canopy-core';
import type { AutomationStore } from './store';
import { skipWhileHostUnavailable } from './host-unavailable-skip';
import { notLiveEnd, staleRunCandidates } from './settlement';

/** The longest the scheduler waits between two reads of the store. */
export const AUTOMATION_SCHEDULER_TICK_MS = 30_000;
/**
 * How long no desktop may be attached before a due schedule is skipped. A
 * daemon that starts before its desktop attaches waits this long first.
 */
export const AUTOMATION_HOST_GRACE_MS = 120_000;
const RECENT_TERMINAL_RUNS = 100;

export interface AutomationExecuteAnswer {
  readonly status: 'done' | 'busy' | 'not_ready';
  readonly unconfirmed: readonly { activityId: string; runId: string }[];
  /** Every run main holds in flight; absent from a desktop too old to say. */
  readonly live?: readonly string[];
}

/** Electron main, over the daemon's owner channel. */
export interface AutomationSchedulerHost {
  /**
   * `attached`: a desktop serves `owner.automation.run.execute`. `unserved`:
   * a desktop is attached that does not, so nothing is run or skipped.
   */
  presence(): 'attached' | 'unserved' | 'detached';
  onPresenceChange(listener: () => void): () => void;
  execute(
    request: { activityIds: string[]; revision: string | null },
    signal: AbortSignal,
  ): Promise<AutomationExecuteAnswer>;
}

export interface AutomationSchedulerOptions {
  readonly now?: () => number;
  readonly setTimer?: (run: () => void, ms: number) => () => void;
  readonly tickMs?: number;
  readonly graceMs?: number;
  readonly warn?: (message: string) => void;
}

export type StoredState = NonNullable<AutomationStateResult['state']>;
export type StoredActivity = Record<string, unknown> & { id: string };

export function storedActivities(state: StoredState): StoredActivity[] {
  const rows: readonly unknown[] = state.activities;
  return rows.filter(
    (row): row is StoredActivity =>
      typeof row === 'object' &&
      row !== null &&
      !Array.isArray(row) &&
      typeof (row as { id?: unknown }).id === 'string',
  );
}

/** A schedule this device fires: enabled and not a cloud schedule. */
function firesHere(activity: StoredActivity): boolean {
  return (
    activity.enabled === true &&
    (activity.executionLocation === undefined ||
      activity.executionLocation === 'local')
  );
}

/** The saved next run of a schedule this device fires, when it has one. */
export function savedNextRun(activity: StoredActivity): number | undefined {
  if (!firesHere(activity) || typeof activity.nextRunAt !== 'string')
    return undefined;
  const at = Date.parse(activity.nextRunAt);
  return Number.isFinite(at) ? at : undefined;
}

/**
 * Schedules due at `now`, and those with no saved next run yet, which only
 * Electron main can compute (it saves one on its pass).
 */
export function dueActivityIds(state: StoredState, now: number): string[] {
  return storedActivities(state)
    .filter((activity) => {
      if (!firesHere(activity)) return false;
      const next = savedNextRun(activity);
      return next === undefined || next <= now;
    })
    .map((activity) => activity.id);
}

/** Every running run, then the newest terminal ones the file keeps. */
export function keptRecentRuns(
  runs: readonly CoreAutomationRunRecord[],
): CoreAutomationRunRecord[] {
  let terminal = 0;
  return runs.filter(
    (run) => run.status === 'running' || ++terminal <= RECENT_TERMINAL_RUNS,
  );
}

/**
 * Saves `change` over the state read at `revision`. A refused or malformed
 * save writes nothing: the next pass reads again.
 */
export async function commitStoredState(
  store: AutomationStore,
  revision: string | null,
  state: StoredState,
  change: { activities: unknown[]; recentRuns: unknown[] },
  signal: AbortSignal,
): Promise<void> {
  const parsed = AutomationStateCommitSchema.safeParse({
    expectedRevision: revision,
    activities: change.activities,
    recentRuns: change.recentRuns,
    ...(state.removedScheduleHistory !== undefined && {
      removedScheduleHistory: state.removedScheduleHistory,
    }),
    ...(state.pendingGrantRevocations !== undefined && {
      pendingGrantRevocations: state.pendingGrantRevocations,
    }),
  });
  if (!parsed.success) throw new Error('Automation state is not committable.');
  parsed.data.recentRuns = keptRecentRuns(parsed.data.recentRuns);
  await store.commit(parsed.data, signal);
}

/**
 * Ends each run Electron main admitted but never started because its save
 * could not be confirmed: the daemon is the store's writer, so it settles
 * them, and main owes nothing.
 */
async function failUnconfirmedStarts(
  store: AutomationStore,
  unconfirmed: AutomationExecuteAnswer['unconfirmed'],
  signal: AbortSignal,
): Promise<void> {
  const { revision, state } = await store.get(signal);
  if (!state) return;
  const ids = new Set(unconfirmed.map(({ runId }) => runId));
  const completedAt = new Date().toISOString();
  const ended: CoreAutomationRunRecord[] = [];
  const recentRuns = state.recentRuns.map((row) => {
    const run = row as CoreAutomationRunRecord;
    if (!ids.has(run?.id) || run.status !== 'running') return row;
    const failed: CoreAutomationRunRecord = {
      ...run,
      status: 'failure',
      completedAt,
      error: 'The run did not start because saving it could not be confirmed.',
    };
    delete failed.cancellable;
    ended.push(failed);
    return failed;
  });
  if (ended.length === 0) return;
  await commitStoredState(
    store,
    revision,
    state,
    { activities: state.activities, recentRuns },
    signal,
  );
  for (const run of ended) await store.append(run, signal);
}

/**
 * CAN-9910 A1: core-daemon owns the automation clock. Each pass reads the
 * store, asks the attached desktop to run what is due, and otherwise skips
 * it (see host-unavailable-skip.ts). It keeps no state between passes, so a
 * restart neither loses nor repeats an occurrence: the store's next run and
 * its run rows are the record. A wall-clock read each pass, at most one tick
 * apart, keeps it right across sleep and clock changes.
 */
export class AutomationScheduler {
  private readonly now: () => number;
  private readonly setTimer: (run: () => void, ms: number) => () => void;
  private readonly tickMs: number;
  private readonly graceMs: number;
  private cancelTimer: (() => void) | null = null;
  private stopPresence: (() => void) | null = null;
  private lifetime = new AbortController();
  private running = false;
  private again = false;
  private stopped = true;
  private detachedSince: number | undefined;

  constructor(
    private readonly store: AutomationStore,
    private readonly host: AutomationSchedulerHost,
    private readonly options: AutomationSchedulerOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.setTimer =
      options.setTimer ??
      ((run, ms) => {
        const timer = setTimeout(run, ms);
        timer.unref?.();
        return (): void => clearTimeout(timer);
      });
    this.tickMs = options.tickMs ?? AUTOMATION_SCHEDULER_TICK_MS;
    this.graceMs = options.graceMs ?? AUTOMATION_HOST_GRACE_MS;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.lifetime = new AbortController();
    this.detachedSince = this.now();
    this.stopPresence = this.host.onPresenceChange(() => this.kick());
    this.kick();
  }

  stop(): void {
    this.stopped = true;
    this.lifetime.abort();
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.stopPresence?.();
    this.stopPresence = null;
  }

  /** Runs a pass now, or right after the one in flight. */
  kick(): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.cancelTimer?.();
    this.cancelTimer = null;
    void this.pass();
  }

  private async pass(): Promise<void> {
    this.running = true;
    this.again = false;
    const signal = this.lifetime.signal;
    let delay = this.tickMs;
    try {
      const { revision, state } = await this.store.get(signal);
      const now = this.now();
      const presence = this.host.presence();
      if (presence !== 'detached') this.detachedSince = undefined;
      else this.detachedSince ??= now;
      if (!state) return;
      const due = dueActivityIds(state, now);
      for (const activity of storedActivities(state)) {
        const next = savedNextRun(activity);
        if (next !== undefined && next > now)
          delay = Math.min(delay, next - now);
      }
      // CAN-9910 A2-core: a run still `running` that main no longer holds
      // (its end could not be saved) is ended here, never left to hold its
      // routine and skip later occurrences as already running.
      const stale =
        presence === 'attached'
          ? staleRunCandidates(state.recentRuns, now)
          : [];
      if (due.length === 0 && stale.length === 0) return;
      if (presence === 'attached') {
        const answer = await this.host.execute(
          { activityIds: due.slice(0, 1_000), revision },
          signal,
        );
        if (answer.unconfirmed.length > 0)
          await failUnconfirmedStarts(this.store, answer.unconfirmed, signal);
        if (answer.live) {
          const live = new Set(answer.live);
          for (const run of stale) {
            if (live.has(run.id)) continue;
            await this.store.settle(
              { run: notLiveEnd(run, this.now()) },
              signal,
            );
            // Main held the routine's due occurrence: run it now.
            this.again = true;
          }
        }
      } else if (
        presence === 'detached' &&
        now - (this.detachedSince ?? now) >= this.graceMs
      ) {
        await skipWhileHostUnavailable(
          this.store,
          revision,
          state,
          now,
          signal,
        );
      }
    } catch (error) {
      if (!signal.aborted)
        this.options.warn?.(
          `Automation scheduler pass failed: ${error instanceof Error ? error.name : typeof error}`,
        );
    } finally {
      this.running = false;
      if (!this.stopped) {
        if (this.again) this.kick();
        else
          this.cancelTimer = this.setTimer(
            () => {
              this.cancelTimer = null;
              void this.pass();
            },
            Math.max(0, delay),
          );
      }
    }
  }
}
