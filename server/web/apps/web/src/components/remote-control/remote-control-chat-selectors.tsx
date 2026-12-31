import type { ChatPlanReviewApproval } from '@canopy/protocol/remote-control/shell';
import { foldToolResultsIntoToolUses } from '@canopy/ui-shared/lib';
import type { ReactNode } from 'react';
import type {
  RemoteControlAgentModelConfig,
  RemoteControlChatCloudAttachmentRef,
  RemoteControlChatFileReference,
  RemoteControlChatThinkingLevel,
} from '@canopy/protocol/remote-control/shell';
import {
  worktreeChatListKey,
  type RemoteControlChatMessageView,
  type RemoteControlChatSummaryEntity,
  type RemoteControlSessionShellState,
} from './remote-control-types';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import type { RemoteControlTodoItem } from '@canopy/protocol/remote-control/shell';
import { orderRemoteControlChatMessagesForDisplay } from './remote-control-chat-optimistic';
import { CompactTranscriptMessage } from '@canopy/ui-shared/components/chat/CompactTranscriptMessage';
import { Surface } from '@canopy/ui-shared/primitives/Surface';

export { foldToolResultsIntoToolUses };

export { WORKSPACE_ROOT_REPO_ID };
const EMPTY_TODO_ITEMS: readonly RemoteControlTodoItem[] = Object.freeze([]);

export function resolveSendRepoId(input: {
  overrideActive: boolean;
  overrideRepoId: string | undefined;
  projectedRepoId: string | undefined;
}): string | undefined {
  if (input.overrideActive) {
    return input.overrideRepoId ?? WORKSPACE_ROOT_REPO_ID;
  }
  return input.projectedRepoId;
}

export function selectChatMessagesByChatId(
  messages: ReadonlyArray<RemoteControlChatMessageView>,
  chatId: string | undefined,
): RemoteControlChatMessageView[] {
  if (!chatId) return [];
  return foldToolResultsIntoToolUses(
    orderRemoteControlChatMessagesForDisplay(
      messages.filter(
        (m) => m.scope === 'worktree' && m.localChatId === chatId,
      ),
    ),
  );
}

export function selectWorktreeChatMessages(
  messages: ReadonlyArray<RemoteControlChatMessageView>,
  worktreeLocalId: string | undefined,
): RemoteControlChatMessageView[] {
  if (!worktreeLocalId) return [];
  return orderRemoteControlChatMessagesForDisplay(
    messages.filter(
      (m) => m.scope === 'worktree' && m.worktreeLocalId === worktreeLocalId,
    ),
  );
}

export function selectWorktreeChatSummaries(
  state: RemoteControlSessionShellState,
  worktreeLocalId: string | undefined,
): RemoteControlChatSummaryEntity[] {
  if (!worktreeLocalId) return [];
  return state.chatSummaries
    .filter(
      (s) => s.scope === 'worktree' && s.worktreeLocalId === worktreeLocalId,
    )
    .slice()
    .sort((a, b) => {
      const ao = a.order;
      const bo = b.order;
      const aHas = typeof ao === 'number';
      const bHas = typeof bo === 'number';
      if (aHas && bHas) {
        if (ao !== bo) return ao - bo;
      } else if (aHas !== bHas) {
        return aHas ? -1 : 1;
      }
      const ak = a.createdAt ?? '';
      const bk = b.createdAt ?? '';
      const byCreated = ak.localeCompare(bk);
      return byCreated !== 0 ? byCreated : a.chatId.localeCompare(b.chatId);
    });
}

export function selectWorktreeChatListStatus(
  state: RemoteControlSessionShellState,
  workspaceLocalId: string,
  worktreeLocalId: string,
): 'loading' | 'ready' | 'failed' {
  const lists = state.worktreeChatLists;
  if (lists === undefined || isCloudLocalId(workspaceLocalId)) return 'ready';
  if (
    state.chatSummaries.some(
      (summary) =>
        summary.scope === 'worktree' &&
        summary.workspaceLocalId === workspaceLocalId &&
        summary.worktreeLocalId === worktreeLocalId,
    )
  )
    return 'ready';
  const read = lists[worktreeChatListKey(workspaceLocalId, worktreeLocalId)];
  if (read === 'loaded') return 'ready';
  return read === 'failed' ? 'failed' : 'loading';
}

export function selectChatTodoItems(
  state: RemoteControlSessionShellState,
  workspaceLocalId: string,
  worktreeLocalId: string,
  chatId: string,
): readonly RemoteControlTodoItem[] {
  return (
    state.todoLists.find(
      (todo) =>
        todo.workspaceLocalId === workspaceLocalId &&
        todo.worktreeLocalId === worktreeLocalId &&
        todo.chatId === chatId &&
        todo.localId === chatId,
    )?.items ?? EMPTY_TODO_ITEMS
  );
}

export function buildChatSendPayload(input: {
  planReviewApproval?: ChatPlanReviewApproval;
  workspaceLocalId: string | undefined;
  worktreeLocalId: string;
  selectedChatId: string | null;
  text: string;
  userMessageId: string;
  fileReferences?: readonly RemoteControlChatFileReference[];
  cloudAttachments?: readonly RemoteControlChatCloudAttachmentRef[];
  planMode?: boolean;
  thinkingLevel?: RemoteControlChatThinkingLevel;
  fastMode?: boolean;
  proposalMode?: 'optional' | 'required';
  selectedRepoId?: string;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    projectId: input.workspaceLocalId,
    worktreeId: input.worktreeLocalId,
    userMessageId: input.userMessageId,
    text: input.text,
    ...(input.planReviewApproval
      ? { planReviewApproval: input.planReviewApproval }
      : {}),
  };
  if (input.selectedChatId) {
    payload.chatId = input.selectedChatId;
  }
  if (input.fileReferences && input.fileReferences.length > 0) {
    payload.fileReferences = [...input.fileReferences];
  }
  if (input.cloudAttachments && input.cloudAttachments.length > 0) {
    payload.cloudAttachments = [...input.cloudAttachments];
  }
  if (input.planMode !== undefined) {
    payload.planMode = input.planMode;
  }
  const modelConfig: RemoteControlAgentModelConfig = {};
  if (input.thinkingLevel !== undefined) {
    modelConfig.thinkingLevel = input.thinkingLevel;
  }
  if (input.fastMode !== undefined) {
    modelConfig.fastMode = input.fastMode;
  }
  if (Object.keys(modelConfig).length > 0) {
    payload.modelConfig = modelConfig;
  }
  if (input.proposalMode !== undefined) {
    payload.codexProposalMode = input.proposalMode;
  }
  if (input.selectedRepoId !== undefined) {
    payload.selectedRepoId = input.selectedRepoId;
  }
  return payload;
}

export function hasInFlightTurn(
  messages: ReadonlyArray<RemoteControlChatMessageView>,
): boolean {
  for (const m of messages) {
    if (m.status === 'pending' || m.status === 'streaming') {
      return true;
    }
  }
  return false;
}

export function chatMessageKey(message: RemoteControlChatMessageView): string {
  return `${message.localChatId}-${message.localMessageId}`;
}

export function ChatMessageRow({
  message,
}: {
  message: RemoteControlChatMessageView;
}): ReactNode {
  return (
    <CompactTranscriptMessage
      role={message.role}
      status={message.status}
      content={message.content}
    >
      <ChatMessageParts parts={message.parts} />
    </CompactTranscriptMessage>
  );
}

function ChatMessageParts({ parts }: { parts: unknown }): ReactNode {
  if (!Array.isArray(parts) || parts.length === 0) return null;
  return (
    <ul
      className="flex flex-col gap-2 pt-2 text-2xs fg-secondary"
      data-testid="remote-control-chat-message-parts"
    >
      {parts.map((part, idx) => (
        <ChatMessagePart key={idx} part={part} />
      ))}
    </ul>
  );
}

function ChatMessagePart({ part }: { part: unknown }): ReactNode {
  if (!part || typeof part !== 'object') return null;
  const obj = part as Record<string, unknown>;
  const kind =
    typeof obj.type === 'string'
      ? obj.type
      : typeof obj.kind === 'string'
        ? obj.kind
        : 'part';
  const text = pickPartText(obj);
  return (
    <Surface
      as="li"
      variant="subtle"
      corner="8"
      data-testid="remote-control-chat-message-part"
      data-kind={kind}
    >
      <div className="px-2 py-1.5 text-2xs fg-secondary">
        <span className="font-medium fg-secondary">{kind}</span>
        {text && (
          <p className="mt-0.5 whitespace-pre-wrap fg-primary">{text}</p>
        )}
      </div>
    </Surface>
  );
}

function pickPartText(part: Record<string, unknown>): string | null {
  for (const key of ['text', 'content', 'message', 'summary']) {
    const value = part[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}
