import type { RemoteControlSidebarTarget } from '../remote-control-target-types';

export interface RemoteControlPluginsWorkspaceOption {
  localId: string;
  name: string;
}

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
