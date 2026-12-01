/**
 * Pure helpers used by the Portal shell to pick a sane default target and to
 * keep the user's selection visible across async state updates.
 *
 * Plan §F3:
 *   - `resolveDefaultRemoteControlTarget` picks the first available target in this
 *     priority order:
 *
 *       1. First workspace's first worktree.
 *       2. First workspace (without any worktrees).
 *       3. First standalone chat.
 *       4. `{ kind: 'empty' }`.
 *
 *   - `isTargetAvailable` returns `true` if the same id surface is still in
 *     `state`. The shell uses this to detect when an async state update has
 *     dropped the user's selection (e.g. the worktree was removed locally),
 *     in which case the shell falls back to the default. A valid
 *     user-selected target must NEVER be overridden.
 */
import type { RemoteControlViewMode } from '@canopy/protocol/remote-control/shell';
import type { RemoteControlSidebarTarget } from './remote-control-target-types';
import type {
  RemoteControlChatSummaryEntity,
  RemoteControlSessionShellState,
} from './remote-control-types';

/**
 * Pick the most useful default target the shell can show given the
 * currently-known state. Pure; never reads from the DOM or refs.
 */
export function resolveDefaultRemoteControlTarget(
  state: RemoteControlSessionShellState,
  previousTarget?: RemoteControlSidebarTarget,
  previousChats: readonly RemoteControlChatSummaryEntity[] = [],
): RemoteControlSidebarTarget {
  // A cloud task's identity follows its owning tab. When that tab closes,
  // stay with the surviving chats instead of jumping to an unrelated task.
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
  // 1) First workspace that has a first worktree.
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

  // 2) First workspace without worktrees.
  const firstWorkspace = state.workspaces[0];
  if (firstWorkspace) {
    return {
      kind: 'workspace',
      workspaceLocalId: firstWorkspace.localId,
    };
  }

  // 3) First standalone chat.
  const firstStandalone = state.standaloneChats[0];
  if (firstStandalone) {
    return {
      kind: 'standalone-chat',
      standaloneChatId: firstStandalone.localId,
    };
  }

  // 4) Nothing usable yet — render the empty shell.
  return { kind: 'empty' };
}

/**
 * Returns `true` if `target` still resolves to a known entity in `state`.
 *
 * Used by the auto-selection effect in {@link RemoteControlShell} so a valid
 * user-selected target is preserved across async state updates. The empty
 * target is treated as "not available" so the auto-selector can replace it
 * once real entities arrive.
 */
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

/**
 * Map a sidebar target to the persisted {@link RemoteControlViewMode}. Now that the
 * portal sidebar is a single unified list (CAN-1223) there is no user-facing
 * mode switch — the "view mode" is derived purely from what kind of entity the
 * user last selected. Workspace/worktree targets belong to the `worktrees`
 * scope; standalone-chat targets belong to the `standalone-chats` scope. An
 * `empty` target has no scope, so it returns `undefined` and callers should
 * leave the persisted value untouched.
 */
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

/**
 * Pick a default target that belongs to the given view-mode scope. Used to
 * re-sync the visible selection when the server pushes a new persisted
 * `viewMode` (e.g. an external session restart), preserving the pre-CAN-1223
 * behavior where a server-side mode change moved the browser into that scope.
 */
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
  // `worktrees` scope: prefer a workspace/worktree target. Fall back through the
  // default resolver but never land on a standalone chat (that would flip the
  // scope back), so an empty result is returned instead.
  const resolved = resolveDefaultRemoteControlTarget(state);
  return resolved.kind === 'standalone-chat' ? { kind: 'empty' } : resolved;
}

/**
 * Pick the initial target on first render, honoring the persisted
 * {@link RemoteControlViewMode} so a reload restores the user's last-active scope.
 * When the server persisted `standalone-chats` and an active standalone chat
 * exists, the shell opens straight into it; otherwise it falls back to the
 * default target priority (first worktree → first workspace → first chat).
 */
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

/**
 * Restore the specific last-selected target (CAN-1225) when it is still
 * available, otherwise fall back to {@link resolveInitialRemoteControlTarget}. The
 * fallback is what makes the restore safe: a persisted worktree that was
 * deleted/hidden (no longer in `state`) fails {@link isTargetAvailable} and the
 * shell lands on the default target instead of a phantom selection. Pure so the
 * persist/restore + stale-fallback rules are unit-testable without a DOM.
 */
export function resolveRestoredRemoteControlTarget(
  state: RemoteControlSessionShellState,
  persisted: RemoteControlSidebarTarget | null,
): RemoteControlSidebarTarget {
  if (persisted && isTargetAvailable(persisted, state)) {
    return persisted;
  }
  return resolveInitialRemoteControlTarget(state);
}
