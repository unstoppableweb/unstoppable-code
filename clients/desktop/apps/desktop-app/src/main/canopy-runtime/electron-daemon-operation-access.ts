import {
  OPERATION_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonOperationListRoute,
  registerDaemonOperationListRoute,
  type DaemonOperationListClient,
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

async function session(): Promise<DaemonOperationListClient> {
  getElectronDaemonHealth().setConsumerEnabled('operation_list_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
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

export function registerDesktopDaemonOperationListRoute(): () => void {
  return registerDaemonOperationListRoute(
    createDaemonOperationListRoute({
      reachable: () => !getElectronDaemonHealth().isLatched(),
      session,
      unreachableReason: daemonUnreachableReason,
      onFallback: (reason) =>
        getElectronDaemonHealth().noteFallback('operation_list_reads', reason),
    }),
  );
}
