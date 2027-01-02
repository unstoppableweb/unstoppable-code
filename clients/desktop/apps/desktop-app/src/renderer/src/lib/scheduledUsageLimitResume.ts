import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import { isUsageResumeCheck } from '@canopy/protocol/automations';
import {
  USAGE_RESUME_EXPIRED,
  USAGE_RESUME_REFUSAL_MESSAGES,
  USAGE_RESUME_UNCHECKABLE,
} from '@canopy/desktop-shared/lib/usage-limit-resume-outlook';

export interface ScheduledResumeChatKey {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export function isPendingUsageLimitResume(
  activity: ScheduledActivity,
  target: ScheduledResumeChatKey,
  now: number,
): boolean {
  if (!activity.enabled) return false;
  const action = activity.action;
  if (action.type !== 'worktree_session_prompt') return false;
  if (action.purpose !== 'usage_limit_resume') return false;
  if (
    action.workspaceId !== target.workspaceId ||
    action.worktreeId !== target.worktreeId ||
    action.chatId !== target.chatId
  ) {
    return false;
  }
  if (action.resumeWhen === 'provider_usage_clear') return true;
  if (!activity.nextRunAt) return false;
  const next = new Date(activity.nextRunAt).getTime();
  return Number.isFinite(next) && next > now;
}

export function isUsageLimitResumeCheck(activity: ScheduledActivity): boolean {
  return isUsageResumeCheck(activity.action);
}

export type StoppedUsageLimitCheckReason = 'expired' | 'unreadable' | 'refused';

export function findStoppedUsageLimitCheck(
  activities: readonly ScheduledActivity[],
  target: ScheduledResumeChatKey,
  interruption: { detectedAt: number; userMessageId: string },
): StoppedUsageLimitCheckReason | null {
  let newest: { at: number; reason: StoppedUsageLimitCheckReason } | null =
    null;
  for (const activity of activities) {
    const action = activity.action;
    if (
      activity.enabled ||
      action.type !== 'worktree_session_prompt' ||
      action.resumeWhen !== 'provider_usage_clear' ||
      action.workspaceId !== target.workspaceId ||
      action.worktreeId !== target.worktreeId ||
      action.chatId !== target.chatId ||
      action.usageResumeInterruption?.detectedAt !== interruption.detectedAt ||
      action.usageResumeInterruption.userMessageId !==
        interruption.userMessageId ||
      activity.lastResult?.status !== 'failure'
    ) {
      continue;
    }
    const message = activity.lastResult.message;
    const reason: StoppedUsageLimitCheckReason | null =
      message === USAGE_RESUME_EXPIRED
        ? 'expired'
        : message === USAGE_RESUME_UNCHECKABLE
          ? 'unreadable'
          : message === USAGE_RESUME_REFUSAL_MESSAGES.ineligible ||
              message === USAGE_RESUME_REFUSAL_MESSAGES.not_accepted ||
              message === USAGE_RESUME_REFUSAL_MESSAGES.turned_off
            ? 'refused'
            : null;
    if (reason === null) continue;
    const at = Date.parse(activity.lastResult.completedAt);
    if (newest === null || (Number.isFinite(at) && at > newest.at)) {
      newest = { at: Number.isFinite(at) ? at : 0, reason };
    }
  }
  return newest?.reason ?? null;
}

export function findPendingUsageLimitResume(
  activities: readonly ScheduledActivity[],
  target: ScheduledResumeChatKey,
  now: number,
): ScheduledActivity | undefined {
  return activities.find((activity) =>
    isPendingUsageLimitResume(activity, target, now),
  );
}

export function hasPendingUsageLimitResume(
  activities: readonly ScheduledActivity[],
  target: ScheduledResumeChatKey,
  now: number,
): boolean {
  return findPendingUsageLimitResume(activities, target, now) !== undefined;
}
