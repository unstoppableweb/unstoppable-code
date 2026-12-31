import {
  CORE_CHAT_SCOPE_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from './electron-daemon-host';

const owner = new AbortController();

export async function daemonSession(): Promise<ElectronDaemonClient> {
  const { getElectronDaemonConnections, getElectronDaemonFilesContext } =
    await import('./electron-daemon-access');
  const { markUnreachable } = await import('./electron-daemon-connection');
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:chat-scope',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_CHAT_SCOPE_GRANTS.flush, CORE_CHAT_SCOPE_GRANTS.host],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}
