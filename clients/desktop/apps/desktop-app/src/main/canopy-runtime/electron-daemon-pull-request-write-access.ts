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

async function session(): Promise<DaemonPullRequestWriteClient> {
  getElectronDaemonHealth().setConsumerEnabled('pull_request_writes', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:pull-request-writes',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_PULL_REQUEST_GRANTS.lifecycleWrite],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

export function registerDesktopDaemonPullRequestWriteRoute(): () => void {
  const options = (
    family: 'pull_request_writes' | 'pull_request_lifecycle_writes',
  ): DaemonPullRequestWriteRouteOptions => ({
    reachable: () => !getElectronDaemonHealth().isLatched(),
    session,
    unreachableReason: daemonUnreachableReason,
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
