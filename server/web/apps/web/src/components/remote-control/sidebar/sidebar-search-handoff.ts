import type { SidebarChatSearchResult, SidebarSelection } from '@canopy/ui-app';
import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';
import { writeRemoteControlOpenIntent } from '@/components/remote-control/remote-control-open-intent';
import { selectWorktreeChatSummaries } from '@/components/remote-control/remote-control-chat-selectors';
import {
  readPersistedRemoteControlChatId,
  writePersistedRemoteControlChatId,
  writePersistedRemoteControlTarget,
} from '@/components/remote-control/remote-control-selection-persistence';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import { chatRoutePath } from '@/lib/chat-route';
import {
  cloudExternalIdOf,
  isCloudRepositoryWorktree,
} from '@/lib/cloud-client/cloud-snapshot';

/**
 * Hand-offs from the rail on every route but `/chat`, where rows have no local
 * surface to open. A cloud chat has its own URL (REG-3030), so a cloud row or
 * search result navigates straight to `/chat/<chatId>`. Everything else,
 * including a cloud repository worktree with no chat yet (REG-3022), still
 * records the selection plus an `open-selection` intent and navigates to
 * `/chat`, which consumes them once.
 *
 * Either way the selection is persisted, since it is also the last-opened hint
 * a bare `/chat` uses.
 */

/**
 * The chat a cloud row opens on, as the shell would choose it, or `null` when
 * the row has none to name.
 *
 * A Cowork task row is named after the chat that owns it, which is always
 * one of its tabs, so that chat is the answer when no summaries have synced
 * yet. A repository row (REG-3022) is a worktree: its id names no chat, so
 * one with no chat on it has no URL of its own.
 */
function cloudTaskChatId(
  target: {
    readonly workspaceLocalId: string;
    readonly worktreeLocalId: string;
  },
  snapshot: RemoteControlSessionShellState | null,
): string | null {
  const summaries = snapshot
    ? selectWorktreeChatSummaries(snapshot, target.worktreeLocalId)
    : [];
  const persisted = readPersistedRemoteControlChatId(
    CHAT_SHELL_SESSION_ID,
    target.workspaceLocalId,
    target.worktreeLocalId,
  );
  const chatId =
    summaries.find((summary) => summary.chatId === persisted)?.chatId ??
    summaries.find((summary) => summary.active === true)?.chatId ??
    summaries[0]?.chatId;
  if (chatId !== undefined) return cloudExternalIdOf(chatId);
  if (
    snapshot !== null &&
    isCloudRepositoryWorktree(snapshot, target.worktreeLocalId)
  ) {
    return null;
  }
  return cloudExternalIdOf(target.worktreeLocalId);
}

/** Persist a rail selection and return where to navigate for it. */
export function handOffSidebarSelection(
  selection: NonNullable<SidebarSelection>,
  snapshot: RemoteControlSessionShellState | null,
): string {
  writePersistedRemoteControlTarget(CHAT_SHELL_SESSION_ID, selection);
  if (
    selection.kind === 'worktree' &&
    isCloudLocalId(selection.workspaceLocalId)
  ) {
    const chatId = cloudTaskChatId(selection, snapshot);
    // A chat-less repository worktree opens through `/chat`, which lands on
    // the persisted selection: the empty worktree, ready for a first chat.
    if (chatId !== null) return chatRoutePath(chatId);
  }
  writeRemoteControlOpenIntent(CHAT_SHELL_SESSION_ID, 'open-selection');
  return CHAT_PAGE;
}

/**
 * Persist the complete off-route search handoff and return where to navigate:
 * the chat's own URL for a cloud chat, else `/chat`.
 */
export function persistSidebarSearchHandoff(
  result: SidebarChatSearchResult,
): string {
  if (result.kind === 'standalone-chat') {
    writePersistedRemoteControlTarget(CHAT_SHELL_SESSION_ID, {
      kind: 'standalone-chat',
      standaloneChatId: result.chatId,
    });
  } else {
    writePersistedRemoteControlTarget(CHAT_SHELL_SESSION_ID, {
      kind: 'worktree',
      workspaceLocalId: result.workspaceLocalId,
      worktreeLocalId: result.worktreeLocalId,
    });
    writePersistedRemoteControlChatId(
      CHAT_SHELL_SESSION_ID,
      result.workspaceLocalId,
      result.worktreeLocalId,
      result.chatId,
    );
    if (
      isCloudLocalId(result.workspaceLocalId) &&
      isCloudLocalId(result.chatId)
    ) {
      return chatRoutePath(cloudExternalIdOf(result.chatId));
    }
  }
  writeRemoteControlOpenIntent(CHAT_SHELL_SESSION_ID, 'open-selection');
  return CHAT_PAGE;
}
