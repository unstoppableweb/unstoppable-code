import type { RemoteControlSidebarTarget } from '@/components/remote-control/remote-control-target-types';
import type { FirstScreenSelection } from './first-screen-payload';

/** The sidebar target a first-screen selection names, or `null` for none. */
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
