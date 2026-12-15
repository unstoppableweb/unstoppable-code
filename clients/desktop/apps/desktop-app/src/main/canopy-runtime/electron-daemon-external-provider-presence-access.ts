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

/*
 * The bulk project import's provider presence probe (CAN-9912 L6). core-daemon
 * reads the provider stores; Electron main only asks, on its own peer session,
 * and reads no provider store itself.
 */

const QUERY = 'core.workspace.externalProviderPresence.get';

/** Where core-daemon answers the probe: every desktop platform. */
export const DAEMON_EXTERNAL_PROVIDER_PRESENCE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/**
 * The answer when the daemon cannot give one. The probe only gates an
 * invitation, so no evidence is the safe answer; nothing is read in process.
 */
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

/** Main's own session: this app's proven peer, asking for the workspace read. */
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

export interface ExternalProviderPresenceRoute {
  /** Main's session to core-daemon; its own peer session by default. */
  readonly client?: () => Promise<ExternalProviderPresenceClient>;
  /** Whether main has latched the daemon as unusable; the shared health by default. */
  readonly isLatched?: () => boolean;
}

/**
 * core-daemon's presence answer. A latched, unreachable or unadvertising
 * daemon, or a failed query, answers {@link NO_PROVIDER_PRESENCE}.
 */
export async function readExternalProviderPresenceInDaemon(
  route: ExternalProviderPresenceRoute = {},
): Promise<CoreWorkspaceExternalProviderPresenceGetResult> {
  const platform = hostPlatform();
  if (
    platform === null ||
    !DAEMON_EXTERNAL_PROVIDER_PRESENCE_PLATFORMS[platform]
  )
    return NO_PROVIDER_PRESENCE;
  const latched =
    route.isLatched ?? ((): boolean => getElectronDaemonHealth().isLatched());
  if (latched()) return NO_PROVIDER_PRESENCE;
  try {
    const connected = await (route.client ?? session)();
    if (!connected.manifest.has('operations', QUERY))
      return NO_PROVIDER_PRESENCE;
    return await connected.query(QUERY, {});
  } catch {
    return NO_PROVIDER_PRESENCE;
  }
}
