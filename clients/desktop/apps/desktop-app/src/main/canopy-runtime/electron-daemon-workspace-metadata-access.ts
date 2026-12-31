import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  createDaemonWorkspaceMetadataRoute,
  registerDaemonWorkspaceMetadataRoute,
  type DaemonWorkspaceMetadataClient,
} from '../lib/daemon-workspace-metadata-route';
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
 * One of main's own W5 write sessions, never a window, opened lazily under
 * `clientInstanceId` with `grants` (CAN-9912).
 */
export function workspaceMainSession(
  clientInstanceId: string,
  grants: CanopyCallerDescriptor['grants'],
): () => Promise<DaemonWorkspaceMetadataClient> {
  return async (): Promise<DaemonWorkspaceMetadataClient> => {
    getElectronDaemonHealth().setConsumerEnabled('workspace_metadata', true);
    let authorityId: string;
    try {
      ({ authorityId } = await getElectronDaemonFilesContext());
    } catch (error) {
      // Without a trusted host no daemon can start.
      throw markUnreachable(error, 'host_unavailable');
    }
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId,
      authorityId,
      interfaceKind: 'desktop',
      grants,
    };
    return (await getElectronDaemonConnections().get(caller, owner.signal))
      .client;
  };
}

/** The reach, fallback and tracking every main W5 write route shares. */
export interface WorkspaceMainRouteOptions<Client> {
  readonly reachable: () => boolean;
  readonly session: () => Promise<Client>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback: (reason: BackgroundServiceUnreachableReason) => void;
  readonly track: (pending: Promise<unknown>) => void;
}

export function workspaceMainRouteOptions<Client>(
  session: () => Promise<Client>,
  track: (pending: Promise<unknown>) => void,
): WorkspaceMainRouteOptions<Client> {
  return {
    reachable: (): boolean => !getElectronDaemonHealth().isLatched(),
    session,
    unreachableReason: daemonUnreachableReason,
    onFallback: (reason): void => {
      getElectronDaemonHealth().noteFallback('workspace_metadata', reason);
    },
    track,
  };
}

/**
 * Registers the production workspace metadata route (CAN-9912): macOS,
 * Linux and Windows send the local window's own metadata saves to the
 * daemon (`core.workspace.write` reaches every same-user connection, so no
 * peer proof is needed; `repository.add` also requires the launching
 * desktop's proven-peer marker `core.workspace.repository.write`, verified
 * via `isRepositoryAddPeerProven` before send so an attached-not-spawned
 * Windows desktop stays in process). `track` receives each routed save, so
 * the runtime's shutdown waits for it before the daemon sessions close.
 * Registering makes no contact.
 */
export function registerDesktopDaemonWorkspaceMetadataRoute(
  track: (pending: Promise<unknown>) => void,
): () => void {
  return registerDaemonWorkspaceMetadataRoute(
    createDaemonWorkspaceMetadataRoute({
      ...workspaceMainRouteOptions(
        workspaceMainSession('electron-main:workspace-metadata', [
          'core.workspace.write',
          'core.workspace.repository.write',
        ]),
        track,
      ),
      // `core.worktree.update` is advertised iff W5 events are composed AND
      // this session proved it is the launching desktop's peer (same gate as
      // `core.workspace.repository.write` in core-daemon).
      isRepositoryAddPeerProven: (client) =>
        client.manifest.has('operations', 'core.worktree.update'),
    }),
  );
}
