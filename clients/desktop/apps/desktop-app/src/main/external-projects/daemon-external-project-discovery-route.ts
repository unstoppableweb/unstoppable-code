import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  canopyUnavailableError,
  untilCallAborted,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_GRANTS,
  type CanopyCallerDescriptor,
  type CoreWorkspaceExternalProjectDiscoveryScanParams,
  type CoreWorkspaceExternalProjectDiscoveryScanResult,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';

const SCAN = 'core.workspace.externalProjectDiscovery.scan';

export const DAEMON_EXTERNAL_PROJECT_DISCOVERY_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const owner = new AbortController();

function unavailable(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    canopyUnavailableError(
      "The app's background service is unavailable. Try again in a moment.",
    ).payload,
    cause,
  );
}

function selected(): boolean {
  try {
    return DAEMON_EXTERNAL_PROJECT_DISCOVERY_PLATFORMS[
      hostPlatformOperatingSystem()
    ];
  } catch {
    return false;
  }
}

async function connect(): Promise<ElectronDaemonClient> {
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:external-project-discovery',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_GRANTS.host],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

export async function scanExternalProjectsInDaemon(
  request: Pick<
    CoreWorkspaceExternalProjectDiscoveryScanParams,
    'providers' | 'customRoots'
  >,
): Promise<CoreWorkspaceExternalProjectDiscoveryScanResult> {
  if (!selected() || getElectronDaemonHealth().isLatched()) throw unavailable();
  let client: ElectronDaemonClient;
  try {
    client = await connect();
  } catch (error) {
    throw unavailable(error);
  }
  if (!client.manifest.has('operations', SCAN)) throw unavailable();
  try {
    return await untilCallAborted(client.query(SCAN, request), client.signal);
  } catch (error) {
    if (client.signal.aborted) throw unavailable(error);
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}
