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

/** Shared with the `@canopy/ui-app` transcript; see `@canopy/ui-shared/lib`. */
export { foldToolResultsIntoToolUses };

/**
 * Shared chat selectors + message-row renderer, relocated from the retired
 * poller-driven `portal-chat-panel.tsx` (CAN-742). The worktree Code-tab chat
 * now renders through the shared `@canopy/ui-app` ChatPanel; these helpers are
 * still consumed by the retained standalone-chat path and by the worktree
 * shell (chat selection, send-payload construction, snapshot seeding).
 */

/**
 * The workspace-root sentinel now lives in `@canopy/protocol/ui-labels`, so the
 * shared directory picker and this module read one value. Imported (not just
 * re-exported) because `resolveSendRepoId` below needs it in scope, and
 * re-exported because this module is its historical home for the web callers
 * that still read it. The matching `WORKSPACE_ROOT_REPO_NAME` is deliberately
 * not re-exported: the shared picker took the last web reader of it with it.
 */
export { WORKSPACE_ROOT_REPO_ID };
const EMPTY_TODO_ITEMS: readonly RemoteControlTodoItem[] = Object.freeze([]);

/**
 * Resolve the `selectedRepoId` carried on the next `portal.chat.send`.
 *
 * The desktop chat-service only overwrites the persisted `tab.selectedRepoId`
 * when the request carries a non-null value (`request.selectedRepoId == null`
 * is a no-op). So an *explicit* workspace-root selection must go over the wire
 * as the {@link WORKSPACE_ROOT_REPO_ID} sentinel — omitting it (undefined)
 * would leave a previously-selected child repo in place. When the user has not
 * overridden the picker, the projected repo id passes through verbatim (an
 * undefined projection is omitted, and the desktop defaults to the root).
 */
export function resolveSendRepoId(input: {
  /** True once the user has explicitly picked a directory for this chat. */
  overrideActive: boolean;
  /** The user's pick; `undefined` means the workspace root. */
  overrideRepoId: string | undefined;
  /** Projected `RemoteControlChatSummaryEntity.selectedRepoId`, used until overridden. */
  projectedRepoId: string | undefined;
}): string | undefined {
  if (input.overrideActive) {
    return input.overrideRepoId ?? WORKSPACE_ROOT_REPO_ID;
  }
  return input.projectedRepoId;
}

/**
 * Filter the cached chat transcript down to a single chat thread. Frontend
 * plan §3: panels select by `localChatId` so multiple worktree chats render
 * independently. The previous worktree-only filter conflated all threads.
 */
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

/**
 * @deprecated Use {@link selectChatMessagesByChatId}. Kept for tests still
 * pinned to the legacy worktree-only filter; the production panel selects
 * by the explicit chat id.
 */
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

/**
 * Resolve the worktree-scoped chat summaries for a worktree, ordered to mirror
 * the desktop tab bar. The ordering key is, in priority:
 *   1. `order` — the desktop's authoritative 0-based chat-tab index (reflects
 *      insertion order AND manual reorders, and never changes on chat activity).
 *   2. `createdAt` — creation order, for desktops that predate `order`.
 *   3. `chatId` — a stable last resort.
 *
 * Ordering is deliberately NEVER by `lastMessageAt` (recency): chatting in a tab
 * bumps its `lastMessageAt`, which would slide the tab to the end — the desktop
 * keeps it still. Tabs carrying an `order` sort before any that don't, so the
 * optimistic new-tab placeholder (which has no `order`) stays at the end.
 */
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
        // A summary with an explicit order sorts before one without (e.g. the
        // optimistic placeholder), keeping new tabs at the end.
        return aHas ? -1 : 1;
      }
      // Neither has `order` (or they tie): fall back to creation time, then id.
      const ak = a.createdAt ?? '';
      const bk = b.createdAt ?? '';
      const byCreated = ak.localeCompare(bk);
      return byCreated !== 0 ? byCreated : a.chatId.localeCompare(b.chatId);
    });
}

/**
 * Whether a worktree's chat list is known yet. A worktree with chats listed
 * is `ready`. Without any, a host that reads each worktree's chats when it
 * opens (`worktreeChatLists`) says whether that read landed: until it does
 * the worktree is `loading`, not empty, and a failed read is `failed`. A cloud
 * worktree's chats arrive with the overview, even beside a paired computer's
 * map, and any other host's state is complete as it stands.
 */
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

/** Select the TODO projection for one exact workspace/worktree/chat identity. */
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
        // Protocol invariant: a chat_todo row's localId is its chatId.
        todo.localId === chatId,
    )?.items ?? EMPTY_TODO_ITEMS
  );
}

/**
 * Build the canonical `RemoteControlChatSendPayload` for a `portal.chat.send`
 * dispatch (frontend plan §3). The Server panel must include `chatId`
 * **only** when the user has an existing chat selected — omitting it tells
 * local Canopy to create the chat and return the canonical id via the
 * command response. The legacy synthetic `chat-${worktreeLocalId}` fallback
 * is intentionally absent.
 *
 * Exported so tests can pin the wire-shape contract without driving a real
 * DOM (canopy-server's Jest is `node`-only).
 */
export function buildChatSendPayload(input: {
  planReviewApproval?: ChatPlanReviewApproval;
  workspaceLocalId: string | undefined;
  worktreeLocalId: string;
  selectedChatId: string | null;
  text: string;
  userMessageId: string;
  /**
   * Serialized `@`-mention pills from the composer (CAN-742 follow-up).
   * Carried on `RemoteControlChatSendPayload.fileReferences` so the desktop persists
   * them into the user message and expands prompt-kind pills at send time.
   */
  fileReferences?: readonly RemoteControlChatFileReference[];
  /** Ready cloud attachment refs produced by the web composer. */
  cloudAttachments?: readonly RemoteControlChatCloudAttachmentRef[];
  /** Composer settings from the shared chat store; carried inline per send. */
  planMode?: boolean;
  thinkingLevel?: RemoteControlChatThinkingLevel;
  /** Fast-mode toggle (Codex); carried inline via `modelConfig.fastMode`. */
  fastMode?: boolean;
  proposalMode?: 'optional' | 'required';
  /** Multi-repo working directory; `undefined` means the workspace root. */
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
  // Settings ride each send (`RemoteControlChatSendPayload.planMode` / `modelConfig` /
  // `codexProposalMode` / `selectedRepoId`) so the desktop honors the browser
  // composer's toggles.
  if (input.planMode !== undefined) {
    payload.planMode = input.planMode;
  }
  // `modelConfig` carries thinking-level and fast-mode; attach only the keys
  // actually provided so an unset control never overrides the desktop default.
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

/**
 * Returns true when at least one message in `messages` is mid-turn — i.e.
 * the chat is awaiting an assistant reply or streaming one. Used to flip the
 * composer's send button into a stop button.
 */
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

/** Stable key for a chat message regardless of where it is rendered. */
export function chatMessageKey(message: RemoteControlChatMessageView): string {
  return `${message.localChatId}-${message.localMessageId}`;
}

/**
 * Render a single chat message: the role + status header, the streamed
 * text body, and any tool/thinking `parts` blocks. Plan §F6: streaming
 * assistant output must render as it arrives, `parts` must not erase the
 * message text, and `failed`/`cancelled` states must be visually distinct
 * from `complete`.
 */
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

/**
 * Render the optional `parts` array attached to an assistant message.
 * Tool/thinking blocks render alongside the text body — they MUST NOT
 * replace the streamed `content` field.
 */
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
        <span className="font-semibold fg-secondary">{kind}</span>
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
