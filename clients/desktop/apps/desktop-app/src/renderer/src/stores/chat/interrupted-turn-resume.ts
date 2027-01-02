import { create } from 'zustand';
import type { CanopyCapabilities } from '@canopy/app-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  type UsageLimitedChatTarget,
  type UsageLimitedChatItem,
} from '@canopy/desktop-shared/types';
import { resumeRefusalReason } from '@canopy/desktop-shared/lib/resume-refusal-reason';
import { endsInAutomaticTurn } from '@canopy/agent-transcript/lib/automatic-turns';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { describeUsageLimitResumePromptKind } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import { latestRootUserMessageId } from './latest-root-user-message';
import { getEffectiveClaudeChatInterfaceMode } from '@/lib/claude-tui-chats';
import { chatStoreApi } from './store-ref';
import {
  chatBannerKey,
  selectVisibleUsageLimitBanner,
  useAiCreditsBannerStore,
} from '../aiCreditsBannerStore';
import { clearResumedChatUsageLimitBanner } from './tab-utils';
import type { ChatTab } from './types';

export type InterruptedTurnResumePromptKind = NonNullable<
  UsageLimitedChatItem['resumePromptKind']
>;

export interface InterruptedTurnResumeOffer {
  userMessageId: string;
  promptKind?: InterruptedTurnResumePromptKind;
  resumesAutomaticMessage?: true;
}

export function presentableInterruptedTurnResume(
  tab: Pick<
    ChatTab,
    | 'status'
    | 'messages'
    | 'interruptedTurns'
    | 'pendingTurn'
    | 'pendingUserMessages'
    | 'queuedMessages'
    | 'editingQueuedMessageIndex'
    | 'interfaceMode'
    | 'transcriptLoaded'
    | 'transcriptStale'
    | 'transcriptWindow'
    | 'kind'
    | 'readOnly'
  >,
): InterruptedTurnResumeOffer | undefined {
  if (!tab.interruptedTurns) return undefined;
  if (tab.transcriptLoaded === false || tab.transcriptStale) return undefined;
  if (tab.kind === 'file' || tab.readOnly) return undefined;
  if (getEffectiveClaudeChatInterfaceMode(tab.interfaceMode) !== 'canopy') {
    return undefined;
  }
  if (tab.status !== 'idle') return undefined;
  if (tab.pendingTurn || (tab.pendingUserMessages?.length ?? 0) > 0) {
    return undefined;
  }
  if (tab.queuedMessages.length > 0) return undefined;
  if (tab.editingQueuedMessageIndex !== undefined) return undefined;
  const userMessageId = latestRootUserMessageId(tab.messages);
  if (userMessageId === undefined) return undefined;
  const interruption = Object.prototype.hasOwnProperty.call(
    tab.interruptedTurns,
    userMessageId,
  )
    ? tab.interruptedTurns[userMessageId]
    : undefined;
  if (!interruption) return undefined;
  if (interruption.resumedBy !== undefined || interruption.abandoned) {
    return undefined;
  }
  if (
    tab.transcriptWindow?.turns?.some(
      (turn) => turn.id === userMessageId && turn.before !== undefined,
    )
  )
    return undefined;
  const promptKind = describeUsageLimitResumePromptKind(
    tab.messages.filter(
      (message) => !message.parentBlockId && !message.parentToolUseId,
    ),
  );
  if (!promptKind) return undefined;
  return {
    userMessageId,
    promptKind,
    ...(endsInAutomaticTurn(tab.messages) && {
      resumesAutomaticMessage: true as const,
    }),
  };
}

const UNSUPPORTED_PROJECT_IDS: ReadonlySet<string> = new Set([
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
]);

export function supportsInterruptedTurnResume(
  capabilities: Pick<CanopyCapabilities, 'chatWorkflows'>,
  target: UsageLimitedChatTarget,
): boolean {
  return (
    capabilities.chatWorkflows?.interruptedTurnResume === true &&
    !isBotProjectId(target.projectId) &&
    !UNSUPPORTED_PROJECT_IDS.has(target.projectId)
  );
}

export function shouldShowInterruptedTurnResume(input: {
  capabilities: Pick<CanopyCapabilities, 'chatWorkflows'>;
  target: UsageLimitedChatTarget | null;
  userMessageId: string | undefined;
  session: InterruptedTurnResumeSession | undefined;
  usageLimitBannerVisible: boolean;
}): boolean {
  if (input.target === null || input.userMessageId === undefined) return false;
  if (!supportsInterruptedTurnResume(input.capabilities, input.target)) {
    return false;
  }
  if (input.usageLimitBannerVisible) return false;
  return !input.session?.dismissed && input.session?.phase !== 'accepted';
}

export function shouldShowStoppedTurnResume(input: {
  stoppedUserMessageId: string | undefined;
  interruptedUserMessageId: string | undefined;
  interruptedSession: InterruptedTurnResumeSession | undefined;
  interruptedNoticeVisible: boolean;
  usageLimitBannerVisible: boolean;
}): boolean {
  return (
    input.stoppedUserMessageId !== undefined &&
    !input.usageLimitBannerVisible &&
    !input.interruptedNoticeVisible &&
    !(
      input.interruptedSession?.phase === 'accepted' &&
      input.interruptedUserMessageId === input.stoppedUserMessageId
    )
  );
}

export const INTERRUPTED_TURN_RESUME_FAILED_MESSAGE =
  'Could not resume this chat. Try again.';

export interface InterruptedTurnResumeSession {
  dismissed?: true;
  phase?: 'resuming' | 'accepted';
  error?: string;
}

interface InterruptedTurnResumeStoreState {
  sessions: Readonly<Record<string, InterruptedTurnResumeSession>>;
}

export const useInterruptedTurnResumeStore =
  create<InterruptedTurnResumeStoreState>(() => ({ sessions: {} }));

export function interruptedTurnResumeKey(
  target: UsageLimitedChatTarget,
  userMessageId: string,
): string {
  return JSON.stringify([
    target.projectId,
    target.worktreeId,
    target.chatId,
    userMessageId,
  ]);
}

const sessionTargets = new Map<
  string,
  {
    target: UsageLimitedChatTarget;
    userMessageId: string;
  }
>();
const inFlightChats = new Set<string>();

export function reconcileInterruptedTurnResumeSessions(): void {
  if (sessionTargets.size === 0) return;
  const sessions = useInterruptedTurnResumeStore.getState().sessions;
  const next = { ...sessions };
  let changed = false;
  for (const [key, { target, userMessageId }] of Array.from(sessionTargets)) {
    const tab = currentTab(target);
    const interruption =
      tab?.interruptedTurns &&
      Object.prototype.hasOwnProperty.call(tab.interruptedTurns, userMessageId)
        ? tab.interruptedTurns[userMessageId]
        : undefined;
    if (
      tab &&
      interruption &&
      interruption.resumedBy === undefined &&
      !interruption.abandoned &&
      (tab.transcriptLoaded === false ||
        latestRootUserMessageId(tab.messages) === userMessageId)
    )
      continue;
    delete next[key];
    sessionTargets.delete(key);
    changed = true;
  }
  if (changed) useInterruptedTurnResumeStore.setState({ sessions: next });
}

function updateSession(
  key: string,
  update: (
    current: InterruptedTurnResumeSession,
  ) => InterruptedTurnResumeSession,
): void {
  useInterruptedTurnResumeStore.setState((state) => ({
    sessions: { ...state.sessions, [key]: update(state.sessions[key] ?? {}) },
  }));
}

function currentTab(target: UsageLimitedChatTarget): ChatTab | undefined {
  return chatStoreApi()
    .getState()
    .worktreeChats[`${target.projectId}/${target.worktreeId}`]?.tabs.find(
      (candidate) => candidate.id === target.chatId,
    );
}

function currentOffer(
  target: UsageLimitedChatTarget,
): InterruptedTurnResumeOffer | undefined {
  const tab = currentTab(target);
  return tab ? presentableInterruptedTurnResume(tab) : undefined;
}

export function dismissInterruptedTurnResume(
  target: UsageLimitedChatTarget,
  userMessageId: string,
): void {
  const key = interruptedTurnResumeKey(target, userMessageId);
  const session = useInterruptedTurnResumeStore.getState().sessions[key];
  if (session?.phase !== undefined) return;
  if (currentOffer(target)?.userMessageId !== userMessageId) return;
  sessionTargets.set(key, { target, userMessageId });
  updateSession(key, () => ({ dismissed: true }));
}

export async function resumeInterruptedTurn(
  target: UsageLimitedChatTarget,
  userMessageId: string,
  capabilities: Pick<CanopyCapabilities, 'chatWorkflows'>,
): Promise<void> {
  if (!supportsInterruptedTurnResume(capabilities, target)) return;
  const key = interruptedTurnResumeKey(target, userMessageId);
  const session = useInterruptedTurnResumeStore.getState().sessions[key];
  if (session?.phase !== undefined || session?.dismissed) return;
  if (currentOffer(target)?.userMessageId !== userMessageId) return;
  if (
    selectVisibleUsageLimitBanner(
      useAiCreditsBannerStore.getState(),
      target,
    ) !== null
  )
    return;
  const chatKey = JSON.stringify([
    target.projectId,
    target.worktreeId,
    target.chatId,
  ]);
  if (inFlightChats.has(chatKey)) return;
  inFlightChats.add(chatKey);
  sessionTargets.set(key, { target, userMessageId });
  const requestSession: InterruptedTurnResumeSession = { phase: 'resuming' };
  updateSession(key, () => requestSession);
  const answeredNotice =
    useAiCreditsBannerStore.getState().usageLimitByChat[chatBannerKey(target)];
  let accepted = false;
  let reason: string | undefined;
  try {
    const response = await window.api.resumeUsageLimitedChats({
      targets: [
        {
          projectId: target.projectId,
          worktreeId: target.worktreeId,
          chatId: target.chatId,
        },
      ],
    });
    reason = resumeRefusalReason(response);
    accepted =
      response.resumedCount === 1 &&
      !response.failedTargets.some(
        (failed) =>
          failed.projectId === target.projectId &&
          failed.worktreeId === target.worktreeId &&
          failed.chatId === target.chatId,
      );
  } catch {
    accepted = false;
  } finally {
    inFlightChats.delete(chatKey);
  }
  reconcileInterruptedTurnResumeSessions();
  if (useInterruptedTurnResumeStore.getState().sessions[key] !== requestSession)
    return;
  if (accepted) {
    updateSession(key, () => ({ phase: 'accepted' }));
    clearResumedChatUsageLimitBanner(target, answeredNotice);
    return;
  }
  updateSession(key, () => ({
    error: reason ?? INTERRUPTED_TURN_RESUME_FAILED_MESSAGE,
  }));
}
