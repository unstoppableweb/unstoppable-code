import type {
  AutomationRunSettle,
  CoreAutomationRunRecord,
} from '@canopy/protocol/canopy-core';
import type { StoredActivity } from './scheduler';

export function nextFailureStreakStart(
  previous: {
    readonly failureCount?: unknown;
    readonly failureStreakStartedAt?: unknown;
  },
  failureCount: number,
  at: string,
): string | undefined {
  if (failureCount <= 0) return undefined;
  const since = previous.failureStreakStartedAt;
  const failing =
    typeof previous.failureCount === 'number' && previous.failureCount > 0;
  return failing && typeof since === 'string' && since.length > 0 ? since : at;
}

interface UnconfirmedSend {
  readonly delivery?: 'unconfirmed';
  readonly attemptedMessageId?: string;
}

const fieldOf = (value: unknown, name: string): unknown =>
  typeof value === 'object' && value !== null
    ? Reflect.get(value, name)
    : undefined;

function unconfirmedSendOf(result: unknown): UnconfirmedSend {
  const attemptedMessageId = fieldOf(result, 'attemptedMessageId');
  return {
    ...(fieldOf(result, 'delivery') === 'unconfirmed' && {
      delivery: 'unconfirmed' as const,
    }),
    ...(typeof attemptedMessageId === 'string' && { attemptedMessageId }),
  };
}

export function unconfirmedSendAfter(
  earlier: unknown,
  { status }: Pick<CoreAutomationRunRecord, 'status'>,
): UnconfirmedSend | undefined {
  if (status === 'success') return undefined;
  const result = fieldOf(earlier, 'result');
  if (
    fieldOf(earlier, 'status') === 'failure' &&
    fieldOf(result, 'userMessageId') === undefined &&
    fieldOf(result, 'delivery') !== 'not_sent'
  )
    return unconfirmedSendOf(result);
  const kept = fieldOf(earlier, 'unconfirmedSend');
  return kept === undefined ? undefined : unconfirmedSendOf(kept);
}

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
  const passed = Date.parse(
    typeof next.lastScheduledFor === 'string' ? next.lastScheduledFor : '',
  );
  if (!Number.isFinite(passed) || passed < Date.parse(run.scheduledFor))
    next.lastScheduledFor = run.scheduledFor;
  const unconfirmedSend =
    fieldOf(activity.schedule, 'kind') === 'one_time'
      ? unconfirmedSendAfter(activity.lastResult, run)
      : undefined;
  next.lastResult = {
    status: run.status,
    completedAt: lastRunAt,
    ...(run.error ? { message: run.error } : {}),
    ...(run.result ? { result: run.result } : {}),
    ...(unconfirmedSend && { unconfirmedSend }),
  };
  const failures =
    typeof next.failureCount === 'number' ? next.failureCount : 0;
  if (run.status === 'success' || run.status === 'failure') {
    const count = run.status === 'success' ? 0 : failures + 1;
    next.failureCount = count;
    const since = nextFailureStreakStart(
      {
        failureCount: activity.failureCount,
        failureStreakStartedAt: activity.failureStreakStartedAt,
      },
      count,
      lastRunAt,
    );
    if (since === undefined) delete next.failureStreakStartedAt;
    else next.failureStreakStartedAt = since;
  }
  const previous = Date.parse(
    typeof next.updatedAt === 'string' ? next.updatedAt : '',
  );
  next.updatedAt = new Date(
    Number.isFinite(previous) && previous >= now ? previous + 1 : now,
  ).toISOString();
  return next;
}

export const AUTOMATION_RUN_NOT_LIVE_MESSAGE =
  'The app stopped tracking this run before its result was saved. Run it again if needed.';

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
