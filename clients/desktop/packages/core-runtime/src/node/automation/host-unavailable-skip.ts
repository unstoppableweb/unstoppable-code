import { createHash } from 'node:crypto';
import { getNextCronRun } from '@canopy/pipeline-interop/cron-schedule';
import {
  AUTOMATION_HOST_UNAVAILABLE_SKIP_MESSAGE,
  type CoreAutomationRunRecord,
} from '@canopy/protocol/canopy-core';
import { creditsHoldIsCurrent } from '@canopy/protocol/automations/credits-hold';
import type { AutomationStore } from './store';
import {
  commitStoredState,
  savedNextRun,
  storedActivities,
  type StoredActivity,
  type StoredState,
} from './scheduler';

/*
 * CAN-9910 A1, Q2 (provisional, product-visible): a schedule due while no
 * desktop is attached to core-daemon is not held for later. Its occurrence
 * gets a skipped run, `skipReason: 'host_unavailable'`, in its run history,
 * and the schedule moves on. This file, the skip reason and the scheduler's
 * one call to it are the whole of that behavior: without them a due
 * schedule waits for a desktop.
 */

/**
 * A usage check (resume when provider usage clears, CAN-10174) is held, not
 * skipped: its gate needs the desktop, and skipping a one-time check would
 * turn it off for good. It stays due and runs once a desktop is back.
 */
function isUsageCheck(activity: StoredActivity): boolean {
  const action = activity.action as
    | { type?: unknown; resumeWhen?: unknown }
    | undefined;
  return (
    action?.type === 'worktree_session_prompt' &&
    action.resumeWhen === 'provider_usage_clear'
  );
}

/** One row per occurrence, so a pass repeated after a restart adds none. */
function skippedRunId(activityId: string, scheduledFor: string): string {
  return `unavailable-${createHash('sha256')
    .update(JSON.stringify([activityId, scheduledFor]))
    .digest('hex')}`;
}

function advanced(
  activity: StoredActivity,
  scheduledFor: string,
  now: number,
): StoredActivity {
  const next: StoredActivity = { ...activity, lastScheduledFor: scheduledFor };
  delete next.usageLimitWait;
  const schedule = activity.schedule as
    | { kind?: unknown; expression?: unknown }
    | undefined;
  const after =
    schedule?.kind === 'cron' && typeof schedule.expression === 'string'
      ? getNextCronRun(
          schedule.expression,
          new Date(Math.max(Date.parse(scheduledFor), now)),
        )
      : null;
  if (after) next.nextRunAt = after.toISOString();
  else {
    // A one-time schedule (or one with no next time) is spent.
    next.enabled = false;
    delete next.nextRunAt;
  }
  return next;
}

export async function skipWhileHostUnavailable(
  store: AutomationStore,
  revision: string | null,
  state: StoredState,
  now: number,
  signal: AbortSignal,
): Promise<void> {
  const at = new Date(now).toISOString();
  const runs: CoreAutomationRunRecord[] = [];
  const byId = new Map<string, StoredActivity>();
  for (const activity of storedActivities(state)) {
    const next = savedNextRun(activity);
    if (next === undefined || next > now || isUsageCheck(activity)) continue;
    const scheduledFor = activity.nextRunAt as string;
    const id = skippedRunId(activity.id, scheduledFor);
    byId.set(activity.id, advanced(activity, scheduledFor, now));
    // CAN-5727: a schedule held for AI Credits passes its due times without
    // a run row, as desktop main's scheduler does.
    if (creditsHoldIsCurrent(activity)) continue;
    if (
      state.recentRuns.some(
        (row) => (row as { id?: unknown } | null)?.id === id,
      )
    )
      continue;
    runs.push({
      id,
      activityId: activity.id,
      activityName:
        typeof activity.name === 'string' ? activity.name : activity.id,
      scheduledFor,
      manual: false,
      trigger: 'scheduled',
      executionLocation: 'local',
      status: 'skipped',
      skipReason: 'host_unavailable',
      error: AUTOMATION_HOST_UNAVAILABLE_SKIP_MESSAGE,
      startedAt: at,
      completedAt: at,
    });
  }
  if (byId.size === 0) return;
  // History first: a save that then fails leaves the schedule due, and the
  // next pass finds its row by id instead of adding another.
  for (const run of runs) await store.append(run, signal);
  await commitStoredState(
    store,
    revision,
    state,
    {
      activities: state.activities.map((row) => {
        const id = (row as { id?: unknown } | null)?.id;
        return (typeof id === 'string' && byId.get(id)) || row;
      }),
      recentRuns: [...runs, ...state.recentRuns],
    },
    signal,
  );
}
