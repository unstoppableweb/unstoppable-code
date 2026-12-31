import { useLayoutEffect, useRef, type RefObject } from 'react';
import {
  type AgentUsageOverview,
  type AutomationCreateRequest,
  type ResumeUsageLimitedChatsRequest,
  type ResumeUsageLimitedChatsResponse,
  type UsageLimitedChatTarget,
  type UsageLimitResumeInterruption,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  USAGE_LIMIT_RESUME_COPY,
  usageLimitNoticeChatKind,
  usageLimitNoticeSendsToContinue,
} from '@canopy/ui-shared/components';
import type { UsageLimitBannerInfo } from '@/stores/aiCreditsBannerStore';
import {
  classifyUsageLimitResume,
  nextUsageLimitResumeCheckAt,
  USAGE_RESUME_FRESHNESS_MS,
} from '@canopy/desktop-shared/lib/usage-limit-resume-outlook';
import { usageLimitInterruptionEndedByTurn } from '@canopy/desktop-shared/lib/usage-limit-interruption';
import type { UsageLimitResumePrompt } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';

/**
 * What the usage-limit notice's Resume click does (CAN-7483). It is decided
 * by the interrupted provider account's usage, never by the prompt:
 *
 * - `explain`: usage for that account can't be checked; nothing is sent or
 *   scheduled.
 * - `check`: usage isn't known to be clear; schedule a usage check at
 *   `runAt` (the next check, not a promised send).
 * - `schedule`: every blocking window has a known future reset; schedule the
 *   ordinary timed resume at the latest one, or, in an Orchestrator or Bot
 *   chat, the usage check at that time (CAN-8505).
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
 *
 * A Resume that queues behind a running turn (`queuesBehindTurn`: an
 * Orchestrator or Bot chat outside the terminal interface, CAN-8555) is not
 * stopped by the running turn: it goes on with the interruption the notice
 * showed, which main checks again before it starts or queues the send, or
 * binds to its own record when it creates the usage check (CAN-8505). Only
 * a notice that showed none (its record not read yet) stays busy, since main
 * resumes these chats only by their interruption.
 *
 * The click sends only the interruption of the notice it pressed (`notice`):
 * the same provider and interrupted turn. A replacement interruption, read
 * while the earlier one's notice still shows, is stale until its own notice
 * shows, even once an earlier click's read made it the shown one.
 */
export function usageLimitResumeReadReply(
  shown: UsageLimitResumeInterruption | undefined,
  read: UsageLimitResumeInterruption | undefined,
  chatRunning: boolean,
  queuesBehindTurn: boolean,
  notice: UsageLimitNoticeIdentity | undefined,
): 'busy' | 'stale' | 'current' {
  if (
    read === undefined &&
    chatRunning &&
    (!queuesBehindTurn || shown === undefined)
  )
    return 'busy';
  // What the click would send: the read's interruption, or the shown one
  // where a running turn hides the record and the click queues behind it.
  const sent = read ?? (chatRunning ? shown : undefined);
  return isShownUsageLimitResumeInterruption(shown, sent) &&
    (sent === undefined || isNoticeInterruption(notice, sent))
    ? 'current'
    : 'stale';
}

/**
 * Whether an interruption is the one a notice shows: the same provider and
 * interrupted turn (main stamps both from the turn's user message). A notice
 * saved before main stamped its turn names none, so only its provider is
 * compared, as before.
 */
function isNoticeInterruption(
  notice: UsageLimitNoticeIdentity | undefined,
  interruption: UsageLimitResumeInterruption,
): boolean {
  return (
    notice !== undefined &&
    notice.provider === interruption.provider &&
    (notice.interruptedTurnId === undefined ||
      notice.interruptedTurnId === interruption.userMessageId)
  );
}

/**
 * Whether a Resume click queues behind a running turn rather than waiting
 * for the chat to be idle (CAN-8555): an Orchestrator or Bot chat whose
 * notice offers the send (outside the terminal interface). Worktree chats
 * keep CAN-8413's busy reply.
 */
export function usageLimitResumeQueuesBehindTurn(
  target: Pick<UsageLimitedChatTarget, 'projectId'>,
  offer: Pick<UsageLimitNoticeOffer, 'resume' | 'needsSend'> | null,
): boolean {
  return (
    isBotProjectId(target.projectId) &&
    offer?.resume === true &&
    !offer.needsSend
  );
}

/**
 * Whether the notice keeps the interruption its last read showed instead of
 * reading again (CAN-8555). While an Orchestrator or Bot chat's turn runs,
 * main's read leaves its record out, yet its Resume still sends, queued
 * behind the turn. So the notice keeps what its read showed for this same
 * chat, provider and notice; main checks it again at the send. A changed
 * notice, chat or provider, or an idle chat, reads again.
 */
export function keepsShownUsageLimitInterruption(input: {
  readonly queuesBehindTurn: boolean;
  readonly turnIdle: boolean;
  readonly chatKey: string;
  readonly provider: string;
  readonly notice: UsageLimitNoticeIdentity | undefined;
  readonly lastRead: {
    readonly chatKey: string;
    readonly provider: string;
    readonly notice: UsageLimitNoticeIdentity | undefined;
  } | null;
}): boolean {
  const { lastRead } = input;
  return (
    input.queuesBehindTurn &&
    !input.turnIdle &&
    lastRead !== null &&
    input.notice !== undefined &&
    lastRead.chatKey === input.chatKey &&
    lastRead.provider === input.provider &&
    isSameUsageLimitNotice(input.notice, lastRead.notice)
  );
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
 * An Orchestrator or Bot chat outside the terminal interface goes on for every
 * plan but `explain`: a `resume` plan, a fresh read showing usage clear, to
 * the send, which starts now or queues behind a running turn (CAN-8555, see
 * {@link sendUsageLimitResume}); a `check` or `schedule` plan to the usage
 * check bound to the interruption, which main resumes once usage is clear
 * (CAN-8505, see {@link usageLimitResumeScheduleRequest}). Otherwise it sends
 * and schedules nothing, and its reply states only what the app confirmed:
 * - `reset_passed` ("has reset") for `resume` in a terminal-interface chat,
 *   which takes its prompt in the terminal, so main refuses its resume and
 *   its usage check alike;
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
  resumeNeedsSend = false,
): UsageLimitResumeClickReply | undefined {
  if (!isBotProjectId(target.projectId)) {
    return plan.kind === 'explain' ? { kind: 'unreadable' } : undefined;
  }
  if (plan.kind === 'resume')
    return resumeNeedsSend ? { kind: 'reset_passed' } : undefined;
  if (plan.kind !== 'explain' && !resumeNeedsSend) return undefined;
  const resetAt =
    plan.kind === 'schedule' ? Date.parse(plan.runAt) : bannerResetAt;
  return resetAt !== undefined && Number.isFinite(resetAt) && resetAt > now
    ? { kind: 'reset_ahead', resetAt }
    : { kind: 'reset_unconfirmed' };
}

/**
 * The schedule a Resume click creates for a `check` or `schedule` plan
 * (CAN-7483, CAN-8505), at the plan's time. A `check` plan creates the usage
 * check bound to the interruption, which runs once usage reads clear; a
 * `schedule` plan creates the ordinary timed resume at the known reset,
 * except in an Orchestrator or Bot chat, which resumes only through that
 * usage check (main refuses a timed resume for these chats). Main binds the
 * check to its own record of the interruption, refuses one that no longer
 * matches it, and returns an existing check for the same interruption
 * instead of a second one. Main derives a usage check's prompt from the
 * transcript when it runs; `prompt` is what a timed resume sends.
 */
export function usageLimitResumeScheduleRequest(input: {
  readonly target: UsageLimitedChatTarget;
  readonly plan: Extract<UsageLimitResumePlan, { kind: 'check' | 'schedule' }>;
  /** The interruption the click read; a plan other than `explain` has one. */
  readonly interruption: UsageLimitResumeInterruption;
  readonly providerName: string;
  readonly prompt: UsageLimitResumePrompt;
  readonly displayFields: {
    readonly workspaceName?: string;
    readonly worktreeName?: string;
    readonly chatTitle?: string;
  };
}): AutomationCreateRequest {
  const { target, plan, interruption, providerName, prompt } = input;
  const gated = plan.kind === 'check' || isBotProjectId(target.projectId);
  return {
    name: gated
      ? `Resume chat when ${providerName} is back`
      : `Resume chat after ${providerName} usage reset`,
    schedule: { kind: 'one_time', runAt: plan.runAt, timezone: 'local' },
    action: {
      type: 'worktree_session_prompt',
      workspaceId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
      prompt: prompt.text,
      ...(prompt.fileReferences?.length
        ? { fileReferences: prompt.fileReferences }
        : {}),
      ...(prompt.attachmentPaths?.length
        ? { attachmentPaths: prompt.attachmentPaths }
        : {}),
      ...(prompt.attachmentPromptContexts?.length
        ? { attachmentPromptContexts: prompt.attachmentPromptContexts }
        : {}),
      inputMode: prompt.inputMode ?? 'typed',
      purpose: 'usage_limit_resume',
      ...(gated
        ? {
            resumeWhen: 'provider_usage_clear' as const,
            usageResumeInterruption: interruption,
          }
        : {}),
      ...input.displayFields,
    },
  };
}

/** What a Resume click's send ended with, and what the composer says. */
export type UsageLimitResumeSent =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'stale' }
  | {
      readonly kind: 'refused';
      readonly reply:
        | { readonly kind: 'status'; readonly text: string }
        | { readonly kind: 'error'; readonly text: string };
    };

/**
 * The send of a Resume click whose fresh read shows usage clear (CAN-8555).
 * It is an ordinary send through main's trusted resume, in worktree,
 * Orchestrator and Bot chats alike, for every harness outside the terminal
 * interface: main starts the turn now, or queues it behind a running one, and
 * replies `resumedCount: 1`. The click then clears only the notice it
 * pressed, so a newer interruption's notice stays. Any other reply sent
 * nothing, and the record and notice stay. `refused` comes back only while
 * the click is still current, with the composer's reply: an Orchestrator or
 * Bot chat keeps the notice's guidance (usage read clear, so a message
 * continues the chat), and a worktree chat keeps develop's failure. Main
 * refuses these chats while their resume isn't available: a terminal-backed
 * chat, a Bot turned off or archived, a replaced interruption, or a main
 * process that doesn't resume them yet. Otherwise the click is `stale` and
 * says nothing.
 */
export async function sendUsageLimitResume(input: {
  readonly target: UsageLimitedChatTarget;
  /** The interruption the click pressed, which main checks again. */
  readonly interruption: UsageLimitResumeInterruption;
  readonly resume: (
    request: ResumeUsageLimitedChatsRequest,
  ) => Promise<Pick<ResumeUsageLimitedChatsResponse, 'resumedCount'>>;
  readonly clearPressedNotice: () => void;
  readonly stillCurrent: () => boolean;
}): Promise<UsageLimitResumeSent> {
  const response = await input.resume({
    targets: [input.target],
    requireClearUsageFor: input.interruption,
  });
  if (response.resumedCount === 1) {
    input.clearPressedNotice();
    return { kind: 'accepted' };
  }
  if (!input.stillCurrent()) return { kind: 'stale' };
  return {
    kind: 'refused',
    reply: isBotProjectId(input.target.projectId)
      ? { kind: 'status', text: USAGE_LIMIT_RESUME_COPY.resetPassed }
      : { kind: 'error', text: USAGE_LIMIT_RESUME_COPY.resumeFailed },
  };
}

/** A usage-limit notice by its interruption: provider and interrupted turn. */
export type UsageLimitNoticeIdentity = Pick<
  UsageLimitBannerInfo,
  'provider' | 'interruptedTurnId'
>;

/**
 * What ends a chat's usage-limit notice, named by interruption (CAN-8555 I3).
 * Every clear of a notice passes one, so no path clears or updates a notice
 * it can't name:
 * - `turn_started`: main accepted turn `turnId`, or this window's send of it
 *   was accepted. It ends every interruption before it. The notice that
 *   turn's own limit raised is newer than its start and stays: the limit
 *   event and the acceptance travel separately, so the limit can arrive
 *   first. A later turn starts only after this one ends, and a loaded tab
 *   drops an acceptance older than its current turn as stale.
 * - `answered`: an action read the notice before it awaited and ends only
 *   that notice (`undefined` when none showed). A newer interruption's
 *   notice, or one shown meanwhile, stays.
 */
export type UsageLimitNoticeEnd =
  | { readonly kind: 'turn_started'; readonly turnId: string | undefined }
  | {
      readonly kind: 'answered';
      readonly notice: UsageLimitNoticeIdentity | undefined;
    };

/**
 * Whether a chat's notice is still the one an action read before it awaited
 * (CAN-8555 I3): the same provider and interrupted turn, main's identity for
 * the interruption, never a display time. No notice then and none now is
 * the same. Every effect of a Resume click after an await goes through it,
 * and so does a reset read's update of the notice. Another turn's limit
 * replaces the interrupted turn, so a newer interruption's notice, even on
 * the same provider and reset, never takes an older action's effect.
 */
export function isSameUsageLimitNotice(
  current: UsageLimitNoticeIdentity | undefined,
  answered: UsageLimitNoticeIdentity | undefined,
): boolean {
  if (current === undefined || answered === undefined) {
    return current === answered;
  }
  return (
    current.provider === answered.provider &&
    current.interruptedTurnId === answered.interruptedTurnId
  );
}

/**
 * Whether `end` ends the chat's current notice (CAN-8555 I3); see
 * {@link UsageLimitNoticeEnd}. A started turn applies main's rule
 * (`usageLimitInterruptionEndedByTurn`): a notice without an interrupted turn
 * (one saved before main stamped it, or restored by a provider switch) names
 * no turn, so any started turn ends it, as before.
 */
export function usageLimitNoticeEnds(
  current: UsageLimitNoticeIdentity | undefined,
  end: UsageLimitNoticeEnd,
): boolean {
  if (end.kind === 'answered') {
    return isSameUsageLimitNotice(current, end.notice);
  }
  return usageLimitInterruptionEndedByTurn(
    current?.interruptedTurnId,
    end.turnId,
  );
}

/**
 * What the usage-limit notice offers a chat, decided once for its action and
 * its copy (CAN-8555):
 * - `resume`: the notice shows Resume, per the composer's scheduled-send
 *   gate, which hides it in the Claude Code interface.
 * - `needsSend`: an Orchestrator or Bot chat in the terminal interface, which
 *   takes its prompt in the terminal, so main refuses its resume. Its Resume
 *   only says what the app confirmed and asks for a message. Every other
 *   harness, Codex included, resumes through main.
 * - `sendToContinue`: the notice itself says to send a message to continue,
 *   from the shared decision (`usageLimitNoticeSendsToContinue`): an
 *   Orchestrator or Bot chat whose notice shows no Resume, in a tab that can
 *   send.
 * The read-only legacy Orchestrator slot offers neither. Worktree chats keep
 * develop's notice.
 */
export function usageLimitNoticeResume(input: {
  readonly target: Pick<UsageLimitedChatTarget, 'projectId' | 'worktreeId'>;
  readonly terminalBacked: boolean;
  readonly scheduledSends: boolean;
  /** The tab is read-only, so its composer can't send. */
  readonly readOnly: boolean;
}): { resume: boolean; needsSend: boolean; sendToContinue: boolean } {
  const { target } = input;
  const kind = usageLimitNoticeChatKind(target);
  if (kind === 'legacy-orchestrator') {
    return { resume: false, needsSend: false, sendToContinue: false };
  }
  const resume = input.scheduledSends;
  return {
    resume,
    needsSend: kind === 'agent' && input.terminalBacked,
    sendToContinue: usageLimitNoticeSendsToContinue({
      target,
      resume,
      canSend: !input.readOnly,
    }),
  };
}

/** What the notice offered, from {@link usageLimitNoticeResume}. */
export type UsageLimitNoticeOffer = ReturnType<typeof usageLimitNoticeResume>;

/**
 * What a Resume click decided when it was pressed (CAN-8555 I3): the notice
 * it acted on, the offer that notice showed, and the composer mount that
 * showed it. The offer depends on the chat's interface mode and provider,
 * so either can change while the click awaits, and the composer can unmount
 * meanwhile (for example when the chat switches to the Claude Code
 * terminal), leaving its refs at their last values.
 */
export interface UsageLimitClickDecision {
  readonly notice: UsageLimitNoticeIdentity | undefined;
  readonly offer: UsageLimitNoticeOffer | null;
  /** The live composer mount's token; `null` once that composer unmounted. */
  readonly mount: object | null;
}

/**
 * Whether a Resume click may still act after an await (CAN-8555 I3): it
 * pressed a notice, the composer it was pressed in is still mounted, and the
 * chat still shows that notice with the same offer. Otherwise the click does
 * nothing, and the notice stays as the current decision renders it, so a
 * click that offered only guidance, or whose composer is gone, never sends a
 * resume or sets a status.
 */
export function isSameUsageLimitClickDecision(
  current: UsageLimitClickDecision,
  clicked: UsageLimitClickDecision,
): boolean {
  if (clicked.notice === undefined) return false;
  if (clicked.mount === null || current.mount !== clicked.mount) return false;
  if (!isSameUsageLimitNotice(current.notice, clicked.notice)) return false;
  const now = current.offer;
  const then = clicked.offer;
  if (now === null || then === null) return now === then;
  return (
    now.resume === then.resume &&
    now.needsSend === then.needsSend &&
    now.sendToContinue === then.sendToContinue
  );
}

/**
 * A token per composer mount for {@link UsageLimitClickDecision.mount},
 * `null` once that composer unmounts (CAN-8555 I3). The composer's other
 * refs keep their last values after an unmount, so a Resume click captures
 * this token when pressed and acts only while it is still the live one. A
 * layout effect clears it in the commit that removes the composer: React
 * removes it from the DOM before passive cleanups run, and a read the click
 * awaits can resolve in between.
 */
export function useUsageLimitClickMount(): RefObject<object | null> {
  const mount = useRef<object | null>(null);
  useLayoutEffect(() => {
    mount.current = {};
    return (): void => {
      mount.current = null;
    };
  }, []);
  return mount;
}
