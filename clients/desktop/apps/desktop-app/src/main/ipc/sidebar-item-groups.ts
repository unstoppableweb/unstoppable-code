import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type {
  SidebarItemGroup,
  SidebarItemGroupScope,
} from '@canopy/protocol/sidebar';
import { registerIpcHandler } from './register';
import {
  sidebarItemGroupsService,
  type SidebarItemGroupCommitOptions,
} from '../services/sidebar-item-groups-service';
import { assertSidebarChangeAuthorized } from '../services/chat-dispatch-authorization';
import { remoteBridgeCommitGuard } from '../remote-control/host/bridge-window';
import { onSidebarItemGroupsChanged } from '../lib/sidebar-item-groups';
import { sendToAllWindows } from '../lib/window-send';
import { scheduleDesktopSessionSnapshotInvalidation } from '../services/desktop-session-snapshot-invalidation';

let stopProjection: (() => void) | undefined;

/**
 * A remote caller's pairing, captured at entry before any wait, so a bridge
 * closing mid-call can never fall back to local authority (CAN-8093). The
 * service checks it again inside its lock, before it writes. Undefined for
 * this computer's own windows.
 */
function commitOptions(event: {
  readonly sender: { readonly id: number };
}): SidebarItemGroupCommitOptions {
  const canCommit = remoteBridgeCommitGuard(event.sender);
  assertSidebarChangeAuthorized(canCommit);
  return canCommit === undefined ? {} : { canCommit };
}

/** Additive, unmigrated core-owned host IPC; the canonical registry writers stay in place. */
export function registerSidebarItemGroupHandlers(): void {
  stopProjection?.();
  stopProjection = onSidebarItemGroupsChanged((workspaceId) => {
    const scope: SidebarItemGroupScope =
      // Default Bot only: the Portal scope has a dedicated Orchestrator key.
      workspaceId === 'app-advisor'
        ? { appAdvisor: true }
        : { workspaceLocalId: workspaceId };
    sendToAllWindows(IPC_CHANNELS.sidebarItemGroupsChanged, scope);
    scheduleDesktopSessionSnapshotInvalidation();
  });
  registerIpcHandler<[SidebarItemGroupScope], SidebarItemGroup[]>(
    IPC_CHANNELS.sidebarItemGroupsList,
    (_event, scope) => sidebarItemGroupsService.list(scope),
  );
  registerIpcHandler<[unknown], SidebarItemGroup>(
    IPC_CHANNELS.sidebarItemGroupsCreate,
    (event, request) =>
      sidebarItemGroupsService.create(request, commitOptions(event)),
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.sidebarItemGroupsUpdate,
    (event, request) =>
      sidebarItemGroupsService.update(request, commitOptions(event)),
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.sidebarItemGroupsUngroup,
    (event, request) =>
      sidebarItemGroupsService.ungroup(request, commitOptions(event)),
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.sidebarItemGroupsMoveItem,
    (event, request) =>
      sidebarItemGroupsService.moveItem(request, commitOptions(event)),
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.sidebarItemGroupsMoveGroup,
    (_event, request) => sidebarItemGroupsService.moveGroup(request),
  );
}
