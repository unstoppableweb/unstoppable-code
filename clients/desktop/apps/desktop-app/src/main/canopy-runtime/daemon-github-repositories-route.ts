import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_INTEGRATION_GITHUB_REPOSITORIES_GRANT,
  type CanopyCallerDescriptor,
  type CoreIntegrationGitHubRepositoriesReadResult,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from './electron-daemon-host';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';

/*
 * CAN-9912 L6 (Ruling 12:22/12:38): the GitHub repository listing is
 * core-daemon's alone. `github:list-user-repos` and Electron main's
 * `core.integration.resource.list` GitHub port both ask this route; main
 * holds no GitHub listing reader and reads nothing in process when the
 * daemon cannot answer (Mike 12:14:18Z (1)): the failure passes through.
 */

const QUERY = 'core.integration.github.repositories.read';

/** Where core-daemon answers the listing: every desktop platform. */
export const DAEMON_GITHUB_REPOSITORIES_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface GitHubRepositoriesClient {
  readonly query: ElectronDaemonClient['query'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface GitHubRepositoriesRoute {
  /** Main's session to core-daemon; its own peer session by default. */
  readonly client?: () => Promise<GitHubRepositoriesClient>;
  /** Whether main has latched the daemon as unusable; the shared health by default. */
  readonly isLatched?: () => boolean;
  readonly platform?: () => PlatformOperatingSystem | null;
}

const owner = new AbortController();

/** Main's own session: the launching desktop's proven peer. */
async function session(): Promise<GitHubRepositoriesClient> {
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:github-repositories',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_INTEGRATION_GITHUB_REPOSITORIES_GRANT],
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

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The background service cannot list GitHub repositories now.',
    retry: { kind: 'same_request' },
  });
}

/**
 * core-daemon's listing. A latched, unreachable or unadvertising daemon is
 * `unavailable`; the daemon's own failure is rethrown as it answered.
 */
export async function readGitHubRepositoriesInDaemon(
  route: GitHubRepositoriesRoute = {},
  signal?: AbortSignal,
): Promise<CoreIntegrationGitHubRepositoriesReadResult> {
  const platform = (route.platform ?? hostPlatform)();
  if (platform === null || !DAEMON_GITHUB_REPOSITORIES_PLATFORMS[platform])
    throw unavailable();
  const latched =
    route.isLatched ?? ((): boolean => getElectronDaemonHealth().isLatched());
  if (latched()) throw unavailable();
  let connected: GitHubRepositoriesClient;
  try {
    connected = await (route.client ?? session)();
  } catch {
    throw unavailable();
  }
  if (!connected.manifest.has('operations', QUERY)) throw unavailable();
  return connected.query(QUERY, {}, signal ? { signal } : undefined);
}
