import {
  CORE_PULL_REQUEST_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonPullRequestLifecycleWriteRoute,
  registerDaemonPullRequestLifecycleWriteRoute,
  createDaemonPullRequestWriteRoute,
  registerDaemonPullRequestWriteRoute,
  type DaemonPullRequestWriteClient,
  type DaemonPullRequestWriteRouteOptions,
} from '../lib/daemon-pull-request-write-route';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';

const owner = new AbortController();

/**
 * Main's own pull request write session: this app's proven peer, asking for
 * the lifecycle and metadata writes hosted by the daemon. Other PR write
 * operations are refused by the daemon instruction guard. No
 * credential crosses it.
 */
async function session(): Promise<DaemonPullRequestWriteClient> {
  getElectronDaemonHealth().setConsumerEnabled('pull_request_writes', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:pull-request-writes',
    authorityId,
    interfaceKind: 'desktop',
    grants: [
      CORE_PULL_REQUEST_GRANTS.lifecycleWrite,
      CORE_PULL_REQUEST_GRANTS.write,
    ],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

/**
 * Registers the production pull request write route (CAN-9827) and lifecycle
 * write route (CAN-9912): on macOS, Linux and Windows, a window's create, base
 * update, merge, close, reopen, labels, and reviewer requests go to the daemon
 * that launched with this app. Registering makes no contact.
 */
export function registerDesktopDaemonPullRequestWriteRoute(
  host: Pick<DaemonPullRequestWriteRouteOptions, 'platform' | 'platforms'> = {},
): () => void {
  const options = (
    family: 'pull_request_writes' | 'pull_request_lifecycle_writes',
  ): DaemonPullRequestWriteRouteOptions => ({
    ...host,
    reachable: () => !getElectronDaemonHealth().isLatched(),
    session,
    unreachableReason: daemonUnreachableReason,
    // CAN-9913 PR 7.11bg: a window's write never runs in process on an outage.
    failClosed: true,
    onFallback: (reason) =>
      getElectronDaemonHealth().noteFallback(family, reason),
  });
  const unregisterWrite = registerDaemonPullRequestWriteRoute(
    createDaemonPullRequestWriteRoute(options('pull_request_writes')),
  );
  const unregisterLifecycle = registerDaemonPullRequestLifecycleWriteRoute(
    createDaemonPullRequestLifecycleWriteRoute(
      options('pull_request_lifecycle_writes'),
    ),
  );
  return (): void => {
    unregisterWrite();
    unregisterLifecycle();
  };
}
