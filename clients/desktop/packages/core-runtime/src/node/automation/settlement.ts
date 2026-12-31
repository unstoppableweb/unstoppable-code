import type {
  AutomationRunSettle,
  CoreAutomationRunRecord,
} from '@canopy/protocol/canopy-core';
import type { StoredActivity } from './scheduler';

/*
 * CAN-9910 A2-core: core-daemon ends automation runs. Electron main sends
 * its decisions for a run's end (`core.automation.run.settle`); the daemon
 * applies the routine's result here and saves both in one commit. Main keeps
 * no copy of an end it could not save: the live-run check below ends any run
 * main no longer holds.
 */

/** A routine's result after its run ended, as main applied it before. */
export function applyRunEnd(
  activity: StoredActivity,
  run: CoreAutomationRunRecord,
  review: AutomationRunSettle['review'],
  now = Date.now(),
): StoredActivity {
  const next: StoredActivity = { ...activity };
  if (review) {
    next.sharedPipelineReview = review.review;
    if (review.enable) next.enabled = true;
  }
  const lastRunAt = run.completedAt ?? new Date(now).toISOString();
  next.lastRunAt = lastRunAt;
  // Never back: the last slot passed may be later than this run's (CAN-6917).
  const passed = Date.parse(
    typeof next.lastScheduledFor === 'string' ? next.lastScheduledFor : '',
  );
  if (!Number.isFinite(passed) || passed < Date.parse(run.scheduledFor))
    next.lastScheduledFor = run.scheduledFor;
  next.lastResult = {
    status: run.status,
    completedAt: lastRunAt,
    ...(run.error ? { message: run.error } : {}),
    ...(run.result ? { result: run.result } : {}),
  };
  const failures =
    typeof next.failureCount === 'number' ? next.failureCount : 0;
  if (run.status === 'success') next.failureCount = 0;
  else if (run.status === 'failure') next.failureCount = failures + 1;
  const previous = Date.parse(
    typeof next.updatedAt === 'string' ? next.updatedAt : '',
  );
  next.updatedAt = new Date(
    Number.isFinite(previous) && previous >= now ? previous + 1 : now,
  ).toISOString();
  return next;
}

/** The text of a run main stopped holding before its end was saved. */
export const AUTOMATION_RUN_NOT_LIVE_MESSAGE =
  'The app stopped tracking this run before its result was saved. Run it again if needed.';

/**
 * Running rows main may have lost: a run waiting on its workflow ends from
 * the workflow, and one started at or after `before` may not be in a live
 * list main built earlier.
 */
export function staleRunCandidates(
  recentRuns: readonly unknown[],
  before: number,
): CoreAutomationRunRecord[] {
  return recentRuns.filter((row): row is CoreAutomationRunRecord => {
    const run = row as Partial<CoreAutomationRunRecord> | null;
    return (
      run?.status === 'running' &&
      typeof run.id === 'string' &&
      run.result?.pipelineExecutionId === undefined &&
      Date.parse(run.startedAt ?? '') < before
    );
  });
}

/** The failed end of a run main no longer holds live. */
export function notLiveEnd(
  run: CoreAutomationRunRecord,
  now: number,
): CoreAutomationRunRecord & { activityId: string } {
  const completedAt = new Date(now).toISOString();
  const ended: CoreAutomationRunRecord = {
    ...run,
    status: 'failure',
    completedAt,
    durationMs: Math.max(0, now - Date.parse(run.startedAt)) || 0,
    error: AUTOMATION_RUN_NOT_LIVE_MESSAGE,
  };
  delete ended.cancellable;
  return ended;
}
