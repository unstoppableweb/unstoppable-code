import type { ScheduledActivity } from '../types';
import { usageWaitLabel } from './automation-usage-wait';
import { workflowLimitWaitLabel } from './automation-workflow-limit-wait';

export const MEMORY_HOLD_LABEL = 'Delayed · waiting for memory';

export function memoryHoldIsCurrent(
  activity: Pick<ScheduledActivity, 'enabled' | 'nextRunAt' | 'memoryHold'>,
): boolean {
  const hold = activity.memoryHold;
  return (
    hold !== undefined &&
    activity.enabled &&
    hold.scheduledFor === activity.nextRunAt
  );
}

export function memoryHoldLabel(
  activity: Pick<ScheduledActivity, 'enabled' | 'nextRunAt' | 'memoryHold'>,
): string | undefined {
  return memoryHoldIsCurrent(activity) ? MEMORY_HOLD_LABEL : undefined;
}

export function scheduleWaitLabel(
  activity: Pick<
    ScheduledActivity,
    | 'enabled'
    | 'nextRunAt'
    | 'memoryHold'
    | 'usageLimitWait'
    | 'workflowLimitWait'
  >,
): string | undefined {
  return (
    memoryHoldLabel(activity) ??
    usageWaitLabel(activity) ??
    workflowLimitWaitLabel(activity)
  );
}

export function dropStaleMemoryHold(activity: ScheduledActivity): boolean {
  if (!activity.memoryHold || memoryHoldIsCurrent(activity)) return false;
  delete activity.memoryHold;
  return true;
}

export function recordMemoryHold(
  activity: ScheduledActivity,
  held: boolean,
  scheduledFor: string,
  now: Date,
): boolean {
  const current = activity.memoryHold;
  if (!held) {
    if (!current) return false;
    delete activity.memoryHold;
    return true;
  }
  if (current?.scheduledFor === scheduledFor) return false;
  activity.memoryHold = { scheduledFor, since: now.toISOString() };
  return true;
}
