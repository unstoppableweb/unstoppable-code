import {
  OPERATION_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonOperationListRoute,
  registerDaemonOperationListRoute,
  type DaemonOperationListClient,
  type DaemonOperationListRouteOptions,
} from '../lib/daemon-operation-list-route';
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

/** Main's own session: this app's proven peer, asking for reads only. */
async function session(): Promise<DaemonOperationListClient> {
  getElectronDaemonHealth().setConsumerEnabled('operation_list_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:operation-list',
    authorityId,
    interfaceKind: 'desktop',
    grants: [OPERATION_GRANTS.read],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

/**
 * Registers the production operation list route (CAN-9238): where the daemon
 * holds the operation ledger, main's transient-retry readers list operations
 * from it. Registering makes no contact.
 */
export function registerDesktopDaemonOperationListRoute(
  host: Pick<DaemonOperationListRouteOptions, 'platform' | 'platforms'> = {},
): () => void {
  return registerDaemonOperationListRoute(
    createDaemonOperationListRoute({
      ...host,
      reachable: () => !getElectronDaemonHealth().isLatched(),
      session,
      unreachableReason: daemonUnreachableReason,
      onFallback: (reason) =>
        getElectronDaemonHealth().noteFallback('operation_list_reads', reason),
    }),
  );
}
