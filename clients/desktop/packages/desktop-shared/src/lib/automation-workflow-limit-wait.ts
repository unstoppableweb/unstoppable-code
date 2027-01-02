import type { ScheduledActivity } from '../types';

export const WORKFLOW_LIMIT_WAIT_LABEL =
  'Waiting for other workflows to finish';

type WaitingActivity = Pick<
  ScheduledActivity,
  'enabled' | 'nextRunAt' | 'workflowLimitWait'
>;

export function workflowLimitWaitIsCurrent(activity: WaitingActivity): boolean {
  const wait = activity.workflowLimitWait;
  return (
    wait !== undefined &&
    activity.enabled &&
    wait.scheduledFor === activity.nextRunAt
  );
}

export function workflowLimitWaitLabel(
  activity: WaitingActivity,
): string | undefined {
  return workflowLimitWaitIsCurrent(activity)
    ? WORKFLOW_LIMIT_WAIT_LABEL
    : undefined;
}

export function dropStaleWorkflowLimitWait(
  activity: ScheduledActivity,
): boolean {
  if (!activity.workflowLimitWait || workflowLimitWaitIsCurrent(activity))
    return false;
  delete activity.workflowLimitWait;
  return true;
}

export function recordWorkflowLimitWait(
  activity: ScheduledActivity,
  scheduledFor: string,
  now: Date,
): boolean {
  if (activity.workflowLimitWait?.scheduledFor === scheduledFor) return false;
  activity.workflowLimitWait = { scheduledFor, since: now.toISOString() };
  return true;
}
