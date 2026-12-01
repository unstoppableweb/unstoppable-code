import type { CanopyCapabilities } from '@canopy/app-core';
import type { RemoteControlConnectionStatus } from '@canopy/protocol/remote-control/shell';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';

/** The web shell's runtime state that narrows every row's capabilities. */
export interface SidebarHostState {
  readonly commandsDisabled: boolean;
  readonly visibleStatus: RemoteControlConnectionStatus;
}

/** What the row a capability set is for is served by. */
export interface SidebarCapabilityTarget {
  /** The row's project archives softly: retained and restorable. */
  readonly softArchive: boolean;
  /** The row is a cloud workspace's (`cloud:ws:` ids). */
  readonly cloud: boolean;
  /**
   * The row is served by the direct connection to a computer. The relay only
   * ever connects an account to its own computers, so a direct row is the
   * signed-in account's own (CAN-7438).
   */
  readonly direct: boolean;
}

/** A target for chrome that addresses no row: nothing destructive is offered. */
export const NO_ROW_TARGET: SidebarCapabilityTarget = {
  softArchive: false,
  cloud: false,
  direct: false,
};

/**
 * Whether a row id is served by the direct connection: a non-empty id that is
 * not a cloud id. A missing or empty id is never direct. This is not the
 * negation of the `cloud` target flag, which tests only `cloud:ws:` ids.
 */
export function isDirectRowId(localId: string | undefined): boolean {
  return localId !== undefined && localId !== '' && !isCloudLocalId(localId);
}

/**
 * The host's runtime state applied as a further restriction on what the
 * row's own client reported. It never widens. Worktree archive and delete,
 * and standalone chat archive, are offered on a directly connected computer
 * (CAN-7438) and, for removal, on a soft-archive project; nothing is offered
 * while the host cannot send commands.
 */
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
    // The Portal's shared-project flow, or a host's own (cloud Add repository).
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
    // A locked Work Entry archive on the directly connected computer that
    // owns the chat (CAN-7438); restorable from Archived and deleted.
    standaloneChatArchive:
      rowCapabilities.standaloneChatArchive === true &&
      direct &&
      !commandsDisabled &&
      visibleStatus === 'active',
    // A settings write, so it needs no direct rule (CAN-7438). Only the
    // direct child reports it, so a cloud row never offers it.
    workspaceArchiveRetention:
      rowCapabilities.workspaceArchiveRetention === true && !commandsDisabled,
    worktreeRemoval: removalAllowed ? removal : false,
  };
}
