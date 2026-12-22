import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  CanopyCallerDescriptor,
  CoworkUnstartedSend,
} from '@canopy/protocol/canopy-core';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { notifyWorkEntryListChanged } from '../lib/cowork-work-entries';
import { publishSidebarItemGroupsChangedElsewhere } from '../lib/sidebar-item-groups';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import {
  asOperationError,
  daemonWorktreeReadUnavailable,
  isLeaseRefusal,
} from './electron-daemon-worktree-access';

/*
 * CAN-9912 L6 (stacked on CAN-6995 #12932): Electron main's forwarder for
 * `core.workspace.cowork.send.rollback`. Daemon-only on macOS, Linux and
 * Windows (`win32: true`): once core-daemon owns Cowork chat storage, main
 * never writes chat tabs in process. A latched, unreachable, unadvertised,
 * disconnected or lease-lapsed daemon fails closed as `unavailable` (retry
 * `same_request`); any definite daemon refusal propagates unchanged.
 */

export const DAEMON_COWORK_SEND_ROLLBACK_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const OPERATION = 'core.workspace.cowork.send.rollback';
const owner = new AbortController();

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function isDefinitePreCommitRefusal(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return (
    payload !== undefined &&
    (payload.kind === 'invalid_argument' ||
      payload.kind === 'not_found' ||
      payload.kind === 'permission_denied' ||
      payload.kind === 'failed_precondition' ||
      payload.kind === 'capability_unavailable')
  );
}

function signalWorkEntryListRefresh(workspaceId: string): void {
  const resolved = resolveCoworkWorkspaceId(workspaceId);
  publishSidebarItemGroupsChangedElsewhere(resolved);
  notifyWorkEntryListChanged(resolved);
}

export async function rollbackCoworkSendInDaemon(
  params: CoworkUnstartedSend,
): Promise<void> {
  const platform = hostPlatform();
  if (
    platform === null ||
    DAEMON_COWORK_SEND_ROLLBACK_PLATFORMS[platform] !== true
  ) {
    throw daemonWorktreeReadUnavailable();
  }
  getElectronDaemonHealth().setConsumerEnabled('worktree_settings', true);
  if (getElectronDaemonHealth().isLatched()) {
    throw daemonWorktreeReadUnavailable();
  }

  let sent = false;
  let definiteRefusal = false;
  try {
    let authorityId: string;
    try {
      ({ authorityId } = await getElectronDaemonFilesContext());
    } catch (error) {
      throw markUnreachable(error, 'host_unavailable');
    }
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:worktree-settings',
      authorityId,
      interfaceKind: 'desktop',
      grants: ['core.workspace.write'],
    };
    let session;
    try {
      session = (await getElectronDaemonConnections().get(caller, owner.signal))
        .client;
    } catch (error) {
      throw owner.signal.aborted || daemonUnreachableReason(error) !== null
        ? error
        : markUnreachable(error, 'connection_lost');
    }
    if (!session.manifest.has('operations', OPERATION)) {
      throw daemonWorktreeReadUnavailable();
    }
    try {
      sent = true;
      await session.instruction('core.workspace.cowork.send.rollback', params);
    } catch (error) {
      definiteRefusal = isDefinitePreCommitRefusal(error);
      throw session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    }
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('worktree_settings', reason);
      throw daemonWorktreeReadUnavailable();
    }
    if (isLeaseRefusal(error)) {
      throw daemonWorktreeReadUnavailable();
    }
    throw asOperationError(error);
  } finally {
    if (params.entryCreatedAt !== undefined && sent && !definiteRefusal) {
      signalWorkEntryListRefresh(params.workspaceId);
    }
  }
}
