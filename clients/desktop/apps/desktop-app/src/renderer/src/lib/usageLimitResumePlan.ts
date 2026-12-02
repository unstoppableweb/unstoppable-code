import type {
  AgentUsageOverview,
  UsageLimitedChatTarget,
  UsageLimitResumeInterruption,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  classifyUsageLimitResume,
  nextUsageLimitResumeCheckAt,
  USAGE_RESUME_FRESHNESS_MS,
} from '@canopy/desktop-shared/lib/usage-limit-resume-outlook';

/**
 * What the usage-limit notice's Resume click does (CAN-7483). It is decided
 * by the interrupted provider account's usage, never by the prompt:
 *
 * - `explain`: usage for that account can't be checked; nothing is sent or
 *   scheduled.
 * - `check`: usage isn't known to be clear; schedule a usage check at
 *   `runAt` (the next check, not a promised send).
 * - `schedule`: every blocking window has a known future reset; schedule the
 *   ordinary timed resume at the latest one.
 * - `resume`: a fresh read for this interruption shows usage clear; resume
 *   once through the trusted handler, which checks again before it sends.
 */
export type UsageLimitResumePlan =
  | { kind: 'explain' }
  | { kind: 'check'; runAt: string }
  | { kind: 'schedule'; runAt: string }
  | { kind: 'resume' };

export function planUsageLimitResume({
  interruption,
  usage,
  refreshFailed,
  bannerResetAt,
  now,
}: {
  interruption: UsageLimitResumeInterruption | undefined;
  usage: AgentUsageOverview | undefined;
  refreshFailed: boolean;
  /** The notice's reset hint: a check time at most, never leave to send. */
  bannerResetAt: number | undefined;
  /** The decision time, taken after every awaited read. */
  now: number;
}): UsageLimitResumePlan {
  if (!interruption) return { kind: 'explain' };
  const summary = usage?.providers.find(
    (candidate) => candidate.provider === interruption.provider,
  );
  const outlook = classifyUsageLimitResume({
    interruption,
    summary,
    now,
    freshnessMs: USAGE_RESUME_FRESHNESS_MS,
    refreshFailed,
    // The renderer has no separate account identity. A summary without an
    // account can only reach a recheck, and a summary for another account is
    // refused by the classifier, so this never treats a replacement account
    // as the interrupted one.
    currentAccountEmail: summary?.accountEmail ?? interruption.accountEmail,
  });
  switch (outlook.kind) {
    case 'uncheckable':
      return { kind: 'explain' };
    case 'recheck':
      return {
        kind: 'check',
        runAt: nextUsageLimitResumeCheckAt({
          now,
          createdAt: now,
          ...(outlook.retryAt !== undefined
            ? { retryAt: outlook.retryAt }
            : {}),
          ...(bannerResetAt !== undefined ? { bannerResetAt } : {}),
        }),
      };
    case 'reset':
      return { kind: 'schedule', runAt: outlook.runAt };
    case 'clear':
      return { kind: 'resume' };
  }
}

/**
 * What main recorded for this chat's usage limit: the interruption (its
 * provider, the account it hit the limit on, and the interrupted turn) and
 * the reset time, when known. `undefined` when main has no record for it.
 * Reads only this chat's own record (CAN-8413), so Orchestrator and Bot chats,
 * which the account-change listing leaves out, are found too.
 */
export async function readUsageLimitResumeRecord(
  provider: UsageLimitResumeInterruption['provider'],
  target: UsageLimitedChatTarget,
): Promise<
  { interruption?: UsageLimitResumeInterruption; resetsAt?: number } | undefined
> {
  const groups = await window.api.listUsageLimitedIdleChats({
    provider,
    includeUsageResumeInterruption: true,
    target: {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
    },
  });
  // An older paired host ignores `target` and lists every chat.
  for (const group of groups) {
    for (const chat of group.chats) {
      if (
        chat.projectId === target.projectId &&
        chat.worktreeId === target.worktreeId &&
        chat.chatId === target.chatId
      ) {
        return {
          ...(chat.usageResumeInterruption
            ? { interruption: chat.usageResumeInterruption }
            : {}),
          ...(typeof chat.resetsAt === 'number'
            ? { resetsAt: chat.resetsAt }
            : {}),
        };
      }
    }
  }
  return undefined;
}

/**
 * The interruption main recorded for this chat. `undefined` when main has
 * none it can check against (a legacy entry, a proxy account, or no entry).
 */
export async function readUsageLimitResumeInterruption(
  provider: UsageLimitResumeInterruption['provider'],
  target: UsageLimitedChatTarget,
): Promise<UsageLimitResumeInterruption | undefined> {
  return (await readUsageLimitResumeRecord(provider, target))?.interruption;
}

export function sameUsageLimitResumeInterruption(
  left: UsageLimitResumeInterruption | undefined,
  right: UsageLimitResumeInterruption | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.provider === right.provider &&
    left.detectedAt === right.detectedAt &&
    left.userMessageId === right.userMessageId &&
    left.accountEmail === right.accountEmail
  );
}

/**
 * How the notice's Resume click treats its own record read (CAN-8413). The
 * read leaves out a chat whose turn is running, so finding nothing while the
 * chat runs means busy, not replaced or unreadable. Otherwise the read must
 * still find the interruption the notice showed.
 */
export function usageLimitResumeReadReply(
  shown: UsageLimitResumeInterruption | undefined,
  read: UsageLimitResumeInterruption | undefined,
  chatRunning: boolean,
): 'busy' | 'stale' | 'current' {
  if (read === undefined && chatRunning) return 'busy';
  return isShownUsageLimitResumeInterruption(shown, read) ? 'current' : 'stale';
}

/**
 * Whether a record read still finds the interruption the notice showed when
 * Resume was pressed (CAN-8413). A notice that showed none matches only a
 * read that finds none, so a click never binds an interruption it never saw.
 */
function isShownUsageLimitResumeInterruption(
  shown: UsageLimitResumeInterruption | undefined,
  read: UsageLimitResumeInterruption | undefined,
): boolean {
  return shown === undefined
    ? read === undefined
    : sameUsageLimitResumeInterruption(shown, read);
}

/**
 * What the notice's Resume click says instead of sending or scheduling
 * (CAN-8413). `unreadable` when a worktree chat's usage can't be checked;
 * `undefined` when the click goes on to resume or schedule, as in a worktree
 * chat.
 */
export type UsageLimitResumeClickReply =
  | { kind: 'unreadable' }
  | { kind: 'reset_passed' }
  | { kind: 'reset_ahead'; resetAt: number }
  | { kind: 'reset_unconfirmed' };

/**
 * The notice's Resume click reply for a plan (CAN-8413). A worktree chat keeps
 * develop's behavior: `explain` is unreadable, every other plan resumes or
 * schedules.
 *
 * An Orchestrator or Bot chat has no usage resume yet (CAN-8555 resumes it at
 * once, CAN-8505 after the reset), so the click sends and schedules nothing
 * and its reply states only what the app confirmed:
 * - `reset_passed` ("has reset") only after a fresh read shows usage clear
 *   (`resume`);
 * - `reset_ahead` ("resets at <time>") only for a known reset still after
 *   `now`: the read's reset for `schedule`, otherwise the notice's reset;
 * - `reset_unconfirmed` for everything else: a failed read or refresh, a
 *   reset that passed without a read showing usage clear, or no known reset.
 */
export function usageLimitResumeClickReply(
  target: Pick<UsageLimitedChatTarget, 'projectId'>,
  plan: UsageLimitResumePlan,
  bannerResetAt: number | undefined,
  now: number,
): UsageLimitResumeClickReply | undefined {
  if (!isBotProjectId(target.projectId)) {
    return plan.kind === 'explain' ? { kind: 'unreadable' } : undefined;
  }
  if (plan.kind === 'resume') return { kind: 'reset_passed' };
  const resetAt =
    plan.kind === 'schedule' ? Date.parse(plan.runAt) : bannerResetAt;
  return resetAt !== undefined && Number.isFinite(resetAt) && resetAt > now
    ? { kind: 'reset_ahead', resetAt }
    : { kind: 'reset_unconfirmed' };
}
