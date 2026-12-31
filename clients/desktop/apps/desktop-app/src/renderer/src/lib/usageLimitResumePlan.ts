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
import { resumeRefusalReason } from '@canopy/desktop-shared/lib/resume-refusal-reason';
import { usageLimitInterruptionEndedByTurn } from '@canopy/desktop-shared/lib/usage-limit-interruption';
import type { UsageLimitResumePrompt } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';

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
  bannerResetAt: number | undefined;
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
  const sent = read ?? (chatRunning ? shown : undefined);
  return isShownUsageLimitResumeInterruption(shown, sent) &&
    (sent === undefined || isNoticeInterruption(notice, sent))
    ? 'current'
    : 'stale';
}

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

function isShownUsageLimitResumeInterruption(
  shown: UsageLimitResumeInterruption | undefined,
  read: UsageLimitResumeInterruption | undefined,
): boolean {
  return shown === undefined
    ? read === undefined
    : sameUsageLimitResumeInterruption(shown, read);
}

export type UsageLimitResumeClickReply =
  | { kind: 'unreadable' }
  | { kind: 'reset_passed' }
  | { kind: 'reset_ahead'; resetAt: number }
  | { kind: 'reset_unconfirmed' };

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

export function usageLimitResumeScheduleRequest(input: {
  readonly target: UsageLimitedChatTarget;
  readonly plan: Extract<UsageLimitResumePlan, { kind: 'check' | 'schedule' }>;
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

export type UsageLimitResumeSent =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'stale' }
  | {
      readonly kind: 'refused';
      readonly reply:
        | { readonly kind: 'status'; readonly text: string }
        | { readonly kind: 'error'; readonly text: string };
    };

export async function sendUsageLimitResume(input: {
  readonly target: UsageLimitedChatTarget;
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
  const reason = resumeRefusalReason(response);
  return {
    kind: 'refused',
    reply: isBotProjectId(input.target.projectId)
      ? { kind: 'status', text: reason ?? USAGE_LIMIT_RESUME_COPY.resetPassed }
      : { kind: 'error', text: reason ?? USAGE_LIMIT_RESUME_COPY.resumeFailed },
  };
}

export type UsageLimitNoticeIdentity = Pick<
  UsageLimitBannerInfo,
  'provider' | 'interruptedTurnId'
>;

export type UsageLimitNoticeEnd =
  | { readonly kind: 'turn_started'; readonly turnId: string | undefined }
  | {
      readonly kind: 'answered';
      readonly notice: UsageLimitNoticeIdentity | undefined;
    };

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

export function usageLimitNoticeResume(input: {
  readonly target: Pick<UsageLimitedChatTarget, 'projectId' | 'worktreeId'>;
  readonly terminalBacked: boolean;
  readonly scheduledSends: boolean;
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

export type UsageLimitNoticeOffer = ReturnType<typeof usageLimitNoticeResume>;

export interface UsageLimitClickDecision {
  readonly notice: UsageLimitNoticeIdentity | undefined;
  readonly offer: UsageLimitNoticeOffer | null;
  readonly mount: object | null;
}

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
