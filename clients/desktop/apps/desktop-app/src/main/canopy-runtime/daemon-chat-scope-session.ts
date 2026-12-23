import {
  CORE_CHAT_SCOPE_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from './electron-daemon-host';

/*
 * Electron main's chat scope session on core-daemon, kept apart from the
 * scope route so the route stays a thin forwarder (daemon-chat-scope-route.ts
 * re-exports it for its importers).
 */

const owner = new AbortController();

/** Electron main's chat scope session; the import tabs route shares it. */
export async function daemonSession(): Promise<ElectronDaemonClient> {
  // Loaded on first use: the in-process route never opens a daemon session.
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
