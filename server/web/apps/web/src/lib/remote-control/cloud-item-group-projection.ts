import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import type { SidebarItemGroup } from '@canopy/protocol/sidebar';
import {
  cloudItemGroupStateSchema,
  type CloudItemGroupState,
} from '@/lib/cloud/cloud-item-group-contract';
import { projectWorkspaceItemGroups } from '@/lib/cloud-client/cloud-snapshot';

/** Preserve the explicit server capability on incremental workspace responses. */
export function readCloudItemGroupProjection(value: {
  readonly itemGroupingAvailable?: unknown;
  readonly itemGroups?: unknown;
  readonly itemGroupsRevision?: unknown;
}): {
  readonly itemGroupingAvailable: boolean;
  readonly itemGroups?: SidebarItemGroup[];
  readonly itemGroupsRevision?: number;
} {
  const groups = cloudItemGroupStateSchema.safeParse({
    groups: value.itemGroups,
    revision: value.itemGroupsRevision,
  });
  return {
    itemGroupingAvailable: value.itemGroupingAvailable === true,
    ...(groups.success
      ? {
          itemGroups: groups.data.groups,
          itemGroupsRevision: groups.data.revision,
        }
      : {}),
  };
}

export interface ConfirmedCloudItemGroupMutation {
  readonly revision: number;
  readonly kind: 'groups';
  readonly workspaceLocalId: string;
  readonly state: CloudItemGroupState;
}

/**
 * Keep confirmed group state above older authenticated bootstrap projections.
 * Acknowledgements can arrive out of order, so the cache only moves forward by
 * server group revision; a late older reply never replaces a newer one.
 */
export function recordConfirmedCloudItemGroups(
  cache: {
    get(
      key: string,
    ):
      | { readonly kind: string; readonly state?: CloudItemGroupState }
      | undefined;
    set(key: string, mutation: ConfirmedCloudItemGroupMutation): unknown;
  },
  revision: number,
  workspaceLocalId: string,
  groups: CloudItemGroupState,
): (state: RemoteControlSessionShellState) => RemoteControlSessionShellState {
  const key = `groups:${workspaceLocalId}`;
  const cached = cache.get(key);
  if (
    cached?.kind !== 'groups' ||
    (cached.state?.revision ?? -1) < groups.revision
  )
    cache.set(key, {
      kind: 'groups',
      revision,
      workspaceLocalId,
      state: groups,
    });
  return (state) => patchCloudItemGroupState(state, workspaceLocalId, groups);
}

export function replayConfirmedCloudItemGroups(
  state: RemoteControlSessionShellState,
  projected: RemoteControlSessionShellState,
  mutation: ConfirmedCloudItemGroupMutation,
  prune: boolean,
  onPrune: () => void,
): RemoteControlSessionShellState {
  const serverRevision =
    state.workspaces.find(
      (workspace) => workspace.localId === mutation.workspaceLocalId,
    )?.itemGroupsRevision ?? 0;
  if (serverRevision < mutation.state.revision)
    return patchCloudItemGroupState(
      projected,
      mutation.workspaceLocalId,
      mutation.state,
    );
  if (prune) onPrune();
  return projected;
}

export function patchCloudItemGroupState(
  state: RemoteControlSessionShellState,
  workspaceLocalId: string,
  groups: CloudItemGroupState,
): RemoteControlSessionShellState {
  return {
    ...state,
    workspaces: state.workspaces.map((workspace) =>
      workspace.localId !== workspaceLocalId ||
      (workspace.itemGroupsRevision ?? 0) > groups.revision
        ? workspace
        : {
            ...workspace,
            itemGroupsRevision: groups.revision,
            // Resolved against the rows on screen: a repository project's
            // members are chats on worktree rows (REG-3022).
            itemGroups: projectWorkspaceItemGroups(
              state,
              workspaceLocalId,
              groups.groups,
            ),
          },
    ),
  };
}
