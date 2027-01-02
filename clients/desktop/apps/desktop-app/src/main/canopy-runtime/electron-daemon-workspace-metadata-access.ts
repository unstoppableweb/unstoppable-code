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
      isRepositoryAddPeerProven: (client) =>
        client.manifest.has('operations', 'core.worktree.update'),
    }),
  );
}
