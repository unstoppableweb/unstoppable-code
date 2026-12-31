import type { RemoteControlViewMode } from '@canopy/protocol/remote-control/shell';
import type { RemoteControlSidebarTarget } from './remote-control-target-types';
import type {
  RemoteControlChatSummaryEntity,
  RemoteControlSessionShellState,
} from './remote-control-types';

export function resolveDefaultRemoteControlTarget(
  state: RemoteControlSessionShellState,
  previousTarget?: RemoteControlSidebarTarget,
  previousChats: readonly RemoteControlChatSummaryEntity[] = [],
): RemoteControlSidebarTarget {
  if (previousTarget?.kind === 'worktree') {
    const previousChatIds = new Set(
      previousChats
        .filter(
          (chat) =>
            chat.workspaceLocalId === previousTarget.workspaceLocalId &&
            chat.worktreeLocalId === previousTarget.worktreeLocalId,
        )
        .map((chat) => chat.chatId),
    );
    const survivor = state.chatSummaries.find(
      (chat) =>
        previousChatIds.has(chat.chatId) &&
        chat.workspaceLocalId === previousTarget.workspaceLocalId &&
        state.worktrees.some(
          (worktree) =>
            worktree.localId === chat.worktreeLocalId &&
            worktree.workspaceLocalId === chat.workspaceLocalId,
        ),
    );
    if (survivor?.worktreeLocalId)
      return {
        kind: 'worktree',
        workspaceLocalId: previousTarget.workspaceLocalId,
        worktreeLocalId: survivor.worktreeLocalId,
      };
  }
  for (const workspace of state.workspaces) {
    const firstWorktree = state.worktrees.find(
      (w) => w.workspaceLocalId === workspace.localId,
    );
    if (firstWorktree) {
      return {
        kind: 'worktree',
        workspaceLocalId: workspace.localId,
        worktreeLocalId: firstWorktree.localId,
      };
    }
  }

  const firstWorkspace = state.workspaces[0];
  if (firstWorkspace) {
    return {
      kind: 'workspace',
      workspaceLocalId: firstWorkspace.localId,
    };
  }

  const firstStandalone = state.standaloneChats[0];
  if (firstStandalone) {
    return {
      kind: 'standalone-chat',
      standaloneChatId: firstStandalone.localId,
    };
  }

  return { kind: 'empty' };
}

export function isTargetAvailable(
  target: RemoteControlSidebarTarget,
  state: RemoteControlSessionShellState,
): boolean {
  if (target.kind === 'empty') return false;
  if (target.kind === 'worktree') {
    return state.worktrees.some(
      (w) =>
        w.localId === target.worktreeLocalId &&
        w.workspaceLocalId === target.workspaceLocalId,
    );
  }
  if (target.kind === 'workspace') {
    return state.workspaces.some((w) => w.localId === target.workspaceLocalId);
  }
  if (target.kind === 'standalone-chat') {
    return state.standaloneChats.some(
      (c) => c.localId === target.standaloneChatId,
    );
  }
  return false;
}

export function viewModeForTarget(
  target: RemoteControlSidebarTarget,
): RemoteControlViewMode | undefined {
  if (target.kind === 'worktree' || target.kind === 'workspace') {
    return 'worktrees';
  }
  if (target.kind === 'standalone-chat') {
    return 'standalone-chats';
  }
  return undefined;
}

export function resolveTargetForViewMode(
  state: RemoteControlSessionShellState,
  viewMode: RemoteControlViewMode,
): RemoteControlSidebarTarget {
  if (viewMode === 'standalone-chats') {
    const firstActive = state.standaloneChats.find(
      (chat) => chat.archived !== true,
    );
    return firstActive
      ? { kind: 'standalone-chat', standaloneChatId: firstActive.localId }
      : { kind: 'empty' };
  }
  const resolved = resolveDefaultRemoteControlTarget(state);
  return resolved.kind === 'standalone-chat' ? { kind: 'empty' } : resolved;
}

export function resolveInitialRemoteControlTarget(
  state: RemoteControlSessionShellState,
): RemoteControlSidebarTarget {
  if (state.viewMode === 'standalone-chats') {
    const firstActive = state.standaloneChats.find(
      (chat) => chat.archived !== true,
    );
    if (firstActive) {
      return {
        kind: 'standalone-chat',
        standaloneChatId: firstActive.localId,
      };
    }
  }
  return resolveDefaultRemoteControlTarget(state);
}

export function resolveRestoredRemoteControlTarget(
  state: RemoteControlSessionShellState,
  persisted: RemoteControlSidebarTarget | null,
): RemoteControlSidebarTarget {
  if (persisted && isTargetAvailable(persisted, state)) {
    return persisted;
  }
  return resolveInitialRemoteControlTarget(state);
}
