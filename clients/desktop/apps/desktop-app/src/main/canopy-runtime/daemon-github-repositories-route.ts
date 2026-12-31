import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_INTEGRATION_GITHUB_REPOSITORIES_GRANT,
  readAllGitHubRepositories,
  type CanopyCallerDescriptor,
  type CoreIntegrationGitHubRepositoriesReadResult,
} from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { ElectronDaemonClient } from './electron-daemon-host';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';

const QUERY = 'core.integration.github.repositories.read';

export const DAEMON_GITHUB_REPOSITORIES_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface GitHubRepositoriesClient {
  readonly query: ElectronDaemonClient['query'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

const owner = new AbortController();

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

function servesOnlyFirstPage(error: unknown): boolean {
  const older =
    error instanceof CanopyClientError &&
    error.payload.kind === 'invalid_argument';
  if (older)
    logMainProcessWarn(
      '[github] An older background service listed only the most recently updated repositories.',
    );
  return older;
}

export async function readGitHubRepositoriesInDaemon(
  signal?: AbortSignal,
): Promise<CoreIntegrationGitHubRepositoriesReadResult> {
  const platform = hostPlatform();
  if (platform === null || !DAEMON_GITHUB_REPOSITORIES_PLATFORMS[platform])
    throw unavailable();
  if (getElectronDaemonHealth().isLatched()) throw unavailable();
  let connected: GitHubRepositoriesClient;
  try {
    connected = await session();
  } catch {
    throw unavailable();
  }
  if (!connected.manifest.has('operations', QUERY)) throw unavailable();
  return readAllGitHubRepositories(
    (params) => connected.query(QUERY, params, signal ? { signal } : undefined),
    servesOnlyFirstPage,
  );
}
