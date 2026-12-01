/**
 * Workspace-target derivation for the Plugins section (PR 4). It recovers the
 * last selection the user made in the `/chat` remote-control shell via
 * `readPersistedRemoteControlTarget(CHAT_SHELL_SESSION_ID)` — the key `/chat` writes
 * under — and falls back to the first workspace listed.
 */
import type { RemoteControlSidebarTarget } from '../remote-control-target-types';

export interface RemoteControlPluginsWorkspaceOption {
  localId: string;
  name: string;
}

/**
 * Pick the workspace localId the Plugins section should scope its browse
 * commands to. The persisted `/chat` selection wins when it names a workspace
 * (directly or via a worktree) that still exists on the desktop; otherwise
 * the first known workspace. `null` when the desktop has no workspaces at
 * all — callers render an empty state instead of issuing commands.
 */
export function deriveRemoteControlPluginsProjectId(
  persisted: RemoteControlSidebarTarget | null,
  workspaces: readonly RemoteControlPluginsWorkspaceOption[],
): string | null {
  if (
    persisted &&
    (persisted.kind === 'worktree' || persisted.kind === 'workspace') &&
    workspaces.some(
      (workspace) => workspace.localId === persisted.workspaceLocalId,
    )
  ) {
    return persisted.workspaceLocalId;
  }
  return workspaces[0]?.localId ?? null;
}
