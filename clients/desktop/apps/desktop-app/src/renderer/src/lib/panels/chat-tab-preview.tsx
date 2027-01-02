/* eslint-disable react-refresh/only-export-components */
import { useEffect, useMemo, type JSX, type ReactNode } from 'react';
import { isUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import type { PanelTabModel } from '@canopy/ui-shared/panels';
import {
  ChatTabPreviewCard,
  type ChatTabPreviewCardProps,
  type ChatTabPreviewStatus,
} from '@canopy/ui-shared/components/panels';
import type { ChatRuntimeStatus } from '@canopy/desktop-shared/types';
import {
  useChatStore,
  useChatTabRenderState,
  type ChatRenderTarget,
  type ChatTabRenderEntry,
} from '@/stores/chatStore';
import { hasPendingQuestionForChat } from '@/stores/chat/pending-questions';
import { hasPendingApprovalForChat } from '@/stores/chat/pending-approvals';
import type { ChatMessage } from '@/stores/chat/types';
import { noteChatIntent } from '@/stores/chat/chat-prefetch';
import { warmUpChat } from '@/lib/chat-interest';

export type ChatTabPreviewWaiting = 'question' | 'approval' | 'plan' | null;

const WORKING_RUNTIME: ReadonlySet<ChatRuntimeStatus> =
  new Set<ChatRuntimeStatus>(['queued', 'starting', 'streaming', 'completing']);
const STOPPED_RUNTIME: ReadonlySet<ChatRuntimeStatus> =
  new Set<ChatRuntimeStatus>(['cancelled', 'interrupted']);

function textOf(message: ChatMessage): string {
  return message.blocks
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
    .trim();
}

function isDelegatedMessage(message: ChatMessage): boolean {
  return (
    message.parentToolUseId !== undefined || message.parentBlockId !== undefined
  );
}

function isPromptMessage(message: ChatMessage): boolean {
  return (
    message.hidden !== true &&
    !isDelegatedMessage(message) &&
    isUserTurnBoundary(message) &&
    message.blocks.some((block) => block.type === 'text')
  );
}

function isOwnAssistantMessage(message: ChatMessage): boolean {
  return (
    message.role === 'assistant' &&
    message.hidden !== true &&
    !isDelegatedMessage(message)
  );
}

function latestTurnPartlyLoaded(
  tab: ChatTabRenderEntry['tab'],
  promptLoaded: boolean,
): boolean {
  const transcriptWindow = tab?.transcriptWindow;
  if (!transcriptWindow) return false;
  const latest = transcriptWindow.turns?.reduce<
    NonNullable<typeof transcriptWindow.turns>[number] | undefined
  >(
    (newest, candidate) =>
      newest === undefined || candidate.start > newest.start
        ? candidate
        : newest,
    undefined,
  );
  if (latest !== undefined) return latest.before !== undefined;
  return !promptLoaded && transcriptWindow.before !== undefined;
}

export function deriveChatTabPreview(
  entry: ChatTabRenderEntry,
  waiting: ChatTabPreviewWaiting,
): ChatTabPreviewCardProps {
  const { tab, runtime } = entry;
  const messages: readonly ChatMessage[] = tab
    ? [...tab.messages, ...(tab.pendingUserMessages ?? [])]
    : [];
  let promptIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (isPromptMessage(messages[index])) {
      promptIndex = index;
      break;
    }
  }
  const promptMessage = promptIndex >= 0 ? messages[promptIndex] : undefined;
  const turnRows = messages
    .slice(promptIndex + 1)
    .filter((row) => row.hidden !== true && !isDelegatedMessage(row));
  const turn = turnRows.filter(isOwnAssistantMessage);
  const bodyKnown = messages.length > 0;

  const replies = bodyKnown
    ? turn.map(textOf).filter((text) => text.length > 0)
    : [];
  const cachedReply = tab?.transcript?.lastAssistantPreview?.trim() ?? '';
  const toolCount =
    bodyKnown && !latestTurnPartlyLoaded(tab, promptIndex >= 0)
      ? turnRows.reduce(
          (count, message) =>
            count +
            message.blocks.filter((block) => block.type === 'tool_use').length,
          0,
        )
      : null;

  const turnEnd =
    promptMessage !== undefined ? tab?.turnEnds?.[promptMessage.id] : undefined;
  const unacceptedEnd =
    promptMessage !== undefined && turnEnd === undefined && turn.length === 0
      ? tab?.unacceptedTurnEnds?.[promptMessage.id]
      : undefined;
  const lastMessageAt =
    tab?.transcript?.lastMessageAt ?? messages[messages.length - 1]?.timestamp;
  const endedAt =
    unacceptedEnd !== undefined
      ? undefined
      : (turnEnd?.endedAt ?? runtime?.lastActivityAt ?? lastMessageAt);

  const status = previewStatus(entry, waiting, {
    startedAt: runtime?.activeTurn?.startedAt ?? promptMessage?.timestamp,
    endedAt,
    endedOutcome: turnEnd?.outcome ?? unacceptedEnd,
    hasHistory:
      bodyKnown ||
      (tab?.transcript?.messageCount ??
        tab?.transcript?.committedMessageCount ??
        0) > 0,
  });

  return {
    prompt: promptMessage ? textOf(promptMessage) : null,
    replies:
      replies.length > 0 || bodyKnown ? replies : cachedReplyList(cachedReply),
    status,
    toolCount,
  };
}

function cachedReplyList(cachedReply: string): string[] {
  return cachedReply.length > 0 ? [cachedReply] : [];
}

function previewStatus(
  { tab, runtime }: ChatTabRenderEntry,
  waiting: ChatTabPreviewWaiting,
  times: {
    startedAt: number | undefined;
    endedAt: number | undefined;
    endedOutcome: 'completed' | 'failed' | 'cancelled' | undefined;
    hasHistory: boolean;
  },
): ChatTabPreviewStatus {
  if (waiting !== null) return { kind: 'waiting', reason: waiting };
  if (
    tab?.status === 'streaming' ||
    (runtime !== undefined && WORKING_RUNTIME.has(runtime.status))
  ) {
    return times.startedAt === undefined
      ? { kind: 'working' }
      : { kind: 'working', startedAt: times.startedAt };
  }
  if (!times.hasHistory) return { kind: 'empty' };
  const kind =
    times.endedOutcome === 'failed' ||
    tab?.status === 'error' ||
    runtime?.status === 'failed'
      ? 'failed'
      : times.endedOutcome === 'cancelled' ||
          (runtime !== undefined && STOPPED_RUNTIME.has(runtime.status))
        ? 'stopped'
        : 'finished';
  return times.endedAt === undefined
    ? { kind }
    : { kind, endedAt: times.endedAt };
}

function useChatTabPreviewWaiting(
  target: ChatRenderTarget,
): ChatTabPreviewWaiting {
  const { projectId, worktreeId, chatId } = target;
  return useChatStore((state): ChatTabPreviewWaiting => {
    if (
      hasPendingQuestionForChat(
        state.pendingQuestions,
        projectId,
        worktreeId,
        chatId,
      )
    ) {
      return 'question';
    }
    if (
      hasPendingApprovalForChat(
        state.pendingApprovals,
        projectId,
        worktreeId,
        chatId,
      )
    ) {
      return 'approval';
    }
    const planPending =
      Object.values(state.pendingPlanExits).some(
        (pending) => pending.chatId === chatId,
      ) ||
      state.worktreeChats[`${projectId}/${worktreeId}`]?.tabs.some(
        (tab) => tab.id === chatId && tab.pendingPlanExit !== undefined,
      ) === true;
    return planPending ? 'plan' : null;
  });
}

const selectEntry = (entry: ChatTabRenderEntry): ChatTabRenderEntry => entry;

function DesktopChatTabPreview({
  target,
}: {
  target: ChatRenderTarget;
}): JSX.Element {
  const entry = useChatTabRenderState(target, selectEntry);
  const waiting = useChatTabPreviewWaiting(target);
  const { projectId, worktreeId, chatId } = target;
  useEffect(() => {
    warmUpChat({ projectId, worktreeId, chatId }).catch((): void => undefined);
  }, [projectId, worktreeId, chatId]);
  const stale = entry.tab?.transcriptStale === true;
  useEffect(() => {
    if (stale) {
      noteChatIntent({ kind: 'chat', projectId, worktreeId, chatId }, 'focus');
    }
  }, [stale, projectId, worktreeId, chatId]);
  const props = useMemo(
    () => deriveChatTabPreview(entry, waiting),
    [entry, waiting],
  );
  return <ChatTabPreviewCard {...props} />;
}

export function createChatTabHoverCardRenderer(
  projectId: string,
  worktreeId: string,
): (tab: PanelTabModel) => ReactNode | null {
  return (tab): ReactNode | null => {
    const chatId = tab.kind === 'chat' ? tab.instance?.chatTabId : undefined;
    if (chatId === undefined || chatId.length === 0) return null;
    return <DesktopChatTabPreview target={{ projectId, worktreeId, chatId }} />;
  };
}
