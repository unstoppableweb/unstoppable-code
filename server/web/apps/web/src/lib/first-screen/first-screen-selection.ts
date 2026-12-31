import type { RemoteControlSidebarTarget } from '@/components/remote-control/remote-control-target-types';
import type { FirstScreenSelection } from './first-screen-payload';

export function firstScreenSelectionTarget(
  selection: FirstScreenSelection | null,
): RemoteControlSidebarTarget | null {
  if (selection === null) return null;
  return selection.worktreeLocalId === undefined
    ? { kind: 'workspace', workspaceLocalId: selection.workspaceLocalId }
    : {
        kind: 'worktree',
        workspaceLocalId: selection.workspaceLocalId,
        worktreeLocalId: selection.worktreeLocalId,
      };
}
