import type {
  SidebarItemGroup,
  SidebarItemGroupScope,
} from '@canopy/protocol/sidebar';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';

/** Project locally visible groups into the Portal shell snapshot. */
export function projectRemoteControlSidebarItemGroups(
  snapshot: RemoteControlSessionShellState,
  readGroups: (scope: SidebarItemGroupScope) => readonly SidebarItemGroup[],
): RemoteControlSessionShellState {
  return {
    ...snapshot,
    workspaces: snapshot.workspaces.map((workspace) => ({
      ...workspace,
      itemGroups: [...readGroups({ workspaceLocalId: workspace.localId })],
    })),
    appAdvisorItemGroups: [...readGroups({ appAdvisor: true })],
  };
}
