import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  CanopyCallerDescriptor,
  CoreWorkspaceExternalProviderPresenceGetResult,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from './electron-daemon-host';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';

const QUERY = 'core.workspace.externalProviderPresence.get';

export const DAEMON_EXTERNAL_PROVIDER_PRESENCE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export const NO_PROVIDER_PRESENCE: CoreWorkspaceExternalProviderPresenceGetResult =
  {
    providerStoresPresent: false,
    providers: { claude: false, codex: false, t3code: false, opencode: false },
  };

export interface ExternalProviderPresenceClient {
  readonly query: ElectronDaemonClient['query'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

const owner = new AbortController();

async function session(): Promise<ExternalProviderPresenceClient> {
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:external-provider-presence',
    authorityId,
    interfaceKind: 'desktop',
    grants: ['core.workspace.read'],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export async function readExternalProviderPresenceInDaemon(): Promise<CoreWorkspaceExternalProviderPresenceGetResult> {
  const platform = hostPlatform();
  if (
    platform === null ||
    !DAEMON_EXTERNAL_PROVIDER_PRESENCE_PLATFORMS[platform]
  )
    return NO_PROVIDER_PRESENCE;
  if (getElectronDaemonHealth().isLatched()) return NO_PROVIDER_PRESENCE;
  try {
    const connected = await session();
    if (!connected.manifest.has('operations', QUERY))
      return NO_PROVIDER_PRESENCE;
    return await connected.query(QUERY, {});
  } catch {
    return NO_PROVIDER_PRESENCE;
  }
}
