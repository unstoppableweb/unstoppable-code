import { readableSessionRules } from '@canopy/core-runtime/node/chat/hosted-turn-settings';
import {
  narrowApprovalMode,
  turnSessionApprovalRules,
} from '@canopy/desktop-shared/lib/send-approval-narrowing';
import {
  FAIL_CLOSED_APPROVAL_MODE,
  type ApprovalMode,
  type ApprovalRule,
  type PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import { WORKER_AGENT_APPROVAL_MODES } from '@canopy/protocol/canopy-core';
import { parseChatAgentSentInfo } from '@canopy/protocol/remote-control/shell';
import type { ChatTurnApprovalTarget } from './chat-turn-approval-authority';
import {
  isChatTurnWakeNamespace,
  limitsRules,
  type ChatTurnLaunchAttemptRecord,
} from './chat-turn-launch-attempts';
import { readCommittedChatTurns } from './committed-chat-scope';

export interface ResumedAgentLimits {
  readonly approvalMode?: ApprovalMode;
  readonly sessionApprovalRules?: ApprovalRule[];
}

function readable(held: readonly ApprovalRule[]): ApprovalRule[] {
  const rules = readableSessionRules([...held]);
  if (!rules) throw new Error('The saved rules could not be read.');
  return rules;
}

function modeOf({ intent }: ChatTurnLaunchAttemptRecord): ApprovalMode {
  const saved: unknown = Reflect.get(Object(intent?.approval), 'mode');
  return (
    WORKER_AGENT_APPROVAL_MODES.find((mode) => mode === saved) ??
    FAIL_CLOSED_APPROVAL_MODE
  );
}

function strictest(
  held: ResumedAgentLimits,
  { approvalMode, sessionApprovalRules: rules }: ResumedAgentLimits,
): ResumedAgentLimits {
  const before = held.sessionApprovalRules;
  return {
    approvalMode: narrowApprovalMode(
      held.approvalMode ?? 'full-access',
      approvalMode,
    ),
    sessionApprovalRules:
      before && rules
        ? turnSessionApprovalRules(before, undefined, rules)
        : (rules ?? before),
  };
}

interface SavedMessage {
  readonly message?: PersistedChatMessage;
  readonly fromSchedule?: boolean;
}

export async function savedMessage(
  target: ChatTurnApprovalTarget,
  messageId: string,
): Promise<SavedMessage> {
  const { readMainHostedChatPage } =
    await import('../services/main-hosted-host-chat');
  let before: number | undefined;
  for (;;) {
    const page = await readMainHostedChatPage(target, before);
    const message = page.messages.find(({ id }) => id === messageId);
    if (message || page.before === undefined)
      return {
        ...(message && { message }),
        fromSchedule:
          messageId.startsWith('automation-') ||
          page.messages.some(({ id }) => id === `${messageId}-automation-info`),
      };
    if (before !== undefined && page.before >= before)
      throw new Error('The chat could not be read.');
    before = page.before;
  }
}

function limitsWithoutSender(
  attempt: ChatTurnLaunchAttemptRecord | undefined,
  { message, fromSchedule }: SavedMessage,
): ResumedAgentLimits | undefined {
  const sender = parseChatAgentSentInfo(message?.agentSent)?.sender.kind;
  const noSavedRules =
    sender === 'project' ||
    sender === 'pipeline' ||
    fromSchedule === true ||
    message?.scopedCaller !== undefined ||
    attempt?.scoped !== undefined ||
    attempt?.automationRun === true;
  const typedByPerson =
    !noSavedRules &&
    attempt?.agentSent === undefined &&
    message?.agentSent === undefined &&
    message?.userMessageSource !== 'agent' &&
    message?.userMessageSource !== 'hook';
  if (typedByPerson) return undefined;
  return {
    approvalMode: attempt ? modeOf(attempt) : FAIL_CLOSED_APPROVAL_MODE,
    ...(noSavedRules && { sessionApprovalRules: [] }),
  };
}

export async function readResumedAgentLimits(
  target: ChatTurnApprovalTarget,
): Promise<ResumedAgentLimits> {
  const { projectId, worktreeId, chatId, userMessageId, autoResume } = target;
  const saved = await readCommittedChatTurns({ projectId, worktreeId });
  const newest = (messageId: string): ChatTurnLaunchAttemptRecord | undefined =>
    saved?.launchAttempts
      .filter(
        (attempt) =>
          attempt.chatId === chatId &&
          attempt.messageId === messageId &&
          !isChatTurnWakeNamespace(attempt.eventNamespace),
      )
      .sort((a, b) => b.admissionGeneration - a.admissionGeneration)[0];
  const own = newest(userMessageId);
  if (own?.agentSend) return {};
  if (own?.agentSessionRules)
    return { sessionApprovalRules: readable(own.agentSessionRules) };
  const heldWhenSaved = own?.continuesAutomated === true;
  if (heldWhenSaved || (!autoResume && !target.resumesInterruptedTurn))
    return {};
  const turns = Object.entries(
    saved?.tabsFile.tabs.find(({ id }) => id === chatId)?.interruptedTurns ??
      {},
  );
  const behind = (messageId: string, named?: string): string[] => [
    ...(named === undefined ? [] : [named]),
    ...turns
      .filter(([, { resumedBy }]) => resumedBy === messageId)
      .map(([id]) => id),
  ];
  const seen = new Set([userMessageId]);
  const waiting = behind(userMessageId, autoResume?.resumesUserMessageId);
  let held: ResumedAgentLimits = {};
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    const attempt = newest(id);
    if (attempt?.agentSessionRules || attempt?.agentSend) {
      const rules =
        attempt.agentSessionRules ??
        (attempt.agentSend && limitsRules(attempt.agentSend) ? [] : undefined);
      held = strictest(held, {
        approvalMode: modeOf(attempt),
        ...(rules && { sessionApprovalRules: readable(rules) }),
      });
      continue;
    }
    const sent = own ? await savedMessage(target, id) : {};
    const limits = limitsWithoutSender(attempt, sent);
    if (limits) held = strictest(held, limits);
    waiting.push(...behind(id, sent.message?.autoResume?.resumesUserMessageId));
  }
  return held;
}
