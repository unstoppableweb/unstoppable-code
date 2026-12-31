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
    if (chatId !== null) return chatRoutePath(chatId);
  }
  writeRemoteControlOpenIntent(CHAT_SHELL_SESSION_ID, 'open-selection');
  return CHAT_PAGE;
}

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
