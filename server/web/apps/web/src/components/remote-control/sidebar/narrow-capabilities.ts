import type { CanopyCapabilities } from '@canopy/app-core';
import type { RemoteControlConnectionStatus } from '@canopy/protocol/remote-control/shell';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';

export interface SidebarHostState {
  readonly commandsDisabled: boolean;
  readonly visibleStatus: RemoteControlConnectionStatus;
}

export interface SidebarCapabilityTarget {
  readonly softArchive: boolean;
  readonly cloud: boolean;
  readonly direct: boolean;
}

export const NO_ROW_TARGET: SidebarCapabilityTarget = {
  softArchive: false,
  cloud: false,
  direct: false,
};

export function isDirectRowId(localId: string | undefined): boolean {
  return localId !== undefined && localId !== '' && !isCloudLocalId(localId);
}

export function narrowSidebarCapabilities(
  rowCapabilities: CanopyCapabilities,
  { commandsDisabled, visibleStatus }: SidebarHostState,
  { softArchive, cloud, direct }: SidebarCapabilityTarget,
): CanopyCapabilities {
  const removalAllowed = (direct || softArchive) && !commandsDisabled;
  const removal =
    rowCapabilities.worktreeRemoval !== false &&
    rowCapabilities.worktreeRemoval !== undefined
      ? rowCapabilities.worktreeRemoval
      : false;
  return {
    ...rowCapabilities,
    worktreeRepositoryAttachment:
      (rowCapabilities.sharedMultiRepo === true ||
        rowCapabilities.worktreeRepositoryAttachment === true) &&
      !commandsDisabled,
    worktreeRetention:
      removal !== false && removalAllowed
        ? rowCapabilities.worktreeRetention
        : undefined,
    itemGrouping:
      rowCapabilities.itemGrouping === true &&
      !commandsDisabled &&
      (cloud || visibleStatus === 'active'),
    workspaceReordering:
      rowCapabilities.workspaceReordering === true && !commandsDisabled,
    worktreeReordering:
      rowCapabilities.worktreeReordering === true && !commandsDisabled,
    standaloneChatArchive:
      rowCapabilities.standaloneChatArchive === true &&
      direct &&
      !commandsDisabled &&
      visibleStatus === 'active',
    workspaceArchiveRetention:
      rowCapabilities.workspaceArchiveRetention === true && !commandsDisabled,
    worktreeRemoval: removalAllowed ? removal : false,
  };
}
