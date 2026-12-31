import { isAbsolute } from 'node:path';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { GitHubCliStatus } from '@canopy/desktop-shared/types';
import {
  CORE_INTEGRATION_GITHUB_CLI_STATUS_GRANT,
  GITHUB_CLI_CONFIG_DIRECTORY_MAX_LENGTH,
  GITHUB_CLI_GITHUB_COM_TOKEN_VARIABLES,
  type CanopyCallerDescriptor,
  type CoreIntegrationGitHubCliStatusReadParams,
  type CoreIntegrationGitHubCliStatusReadResult,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from './electron-daemon-host';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';

const QUERY = 'core.integration.githubCli.status.read';

export const DAEMON_GITHUB_CLI_STATUS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface GitHubCliStatusClient {
  readonly query: ElectronDaemonClient['query'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

const MAX_TOKEN_LENGTH = 16_384;

export function githubCliEnvironmentTokens(
  environment: Readonly<Record<string, string | undefined>>,
): CoreIntegrationGitHubCliStatusReadParams['environmentTokens'] {
  const tokens: Partial<Record<'GH_TOKEN' | 'GITHUB_TOKEN', string>> = {};
  for (const key of GITHUB_CLI_GITHUB_COM_TOKEN_VARIABLES) {
    const value = environment[key];
    if (value && value.length <= MAX_TOKEN_LENGTH) tokens[key] = value;
  }
  return Object.keys(tokens).length > 0 ? tokens : undefined;
}

const owner = new AbortController();

async function session(): Promise<GitHubCliStatusClient> {
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:github-cli-status',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_INTEGRATION_GITHUB_CLI_STATUS_GRANT],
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
    message: 'The background service cannot check the GitHub CLI now.',
    retry: { kind: 'same_request' },
  });
}

export const GITHUB_CLI_STATUS_REPLY_DEADLINE_MS = 20_000;

function untilAborted<T>(step: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(unavailable());
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(unavailable());
    signal.addEventListener('abort', abort, { once: true });
    step.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort);
    });
  });
}

export async function readGitHubCliStatusInDaemon(): Promise<CoreIntegrationGitHubCliStatusReadResult> {
  const platform = hostPlatform();
  if (platform === null || !DAEMON_GITHUB_CLI_STATUS_PLATFORMS[platform])
    throw unavailable();
  if (getElectronDaemonHealth().isLatched()) throw unavailable();
  const reply = new AbortController();
  const deadline = setTimeout(() => {
    reply.abort(new Error('The daemon did not answer in time.'));
  }, GITHUB_CLI_STATUS_REPLY_DEADLINE_MS);
  deadline.unref?.();
  try {
    let connected: GitHubCliStatusClient;
    try {
      connected = await untilAborted(session(), reply.signal);
    } catch {
      throw unavailable();
    }
    if (!connected.manifest.has('operations', QUERY)) throw unavailable();
    return await untilAborted(
      connected.query(QUERY, githubCliStatusHandoff(process.env), {
        signal: reply.signal,
      }),
      reply.signal,
    );
  } finally {
    clearTimeout(deadline);
  }
}

export function githubCliStatusHandoff(
  environment: Readonly<Record<string, string | undefined>>,
): CoreIntegrationGitHubCliStatusReadParams {
  const environmentTokens = githubCliEnvironmentTokens(environment);
  const configDirectory = environment.GH_CONFIG_DIR;
  return {
    ...(environmentTokens && { environmentTokens }),
    ...(configDirectory &&
      configDirectory.length <= GITHUB_CLI_CONFIG_DIRECTORY_MAX_LENGTH &&
      !configDirectory.includes('\0') &&
      isAbsolute(configDirectory) && { configDirectory }),
  };
}

const NOT_AUTHENTICATED = 'GitHub CLI is not authenticated.';

export function legacyGitHubCliStatusFromDaemon({
  state,
  githubCli,
}: CoreIntegrationGitHubCliStatusReadResult): GitHubCliStatus {
  const unauthenticated = (
    error: string,
    hasCredentialStoreLogin = false,
  ): GitHubCliStatus => ({
    authenticated: false,
    username: null,
    error,
    tokenSource: null,
    envOverride: false,
    envOverrideName: null,
    hasCredentialStoreLogin,
  });
  if (githubCli.unavailableReason === 'not_installed')
    return unauthenticated('GitHub CLI (gh) is not installed.');
  if (githubCli.unavailableReason === 'unparseable_output')
    return unauthenticated('Unable to parse GitHub CLI status output.');
  if (state !== 'connected')
    return unauthenticated(
      NOT_AUTHENTICATED,
      githubCli.hasCredentialStoreLogin,
    );
  const envOverrideName = githubCli.environmentVariable;
  return {
    authenticated: true,
    username: githubCli.login,
    error: null,
    tokenSource: envOverrideName ?? githubCli.tokenSourceKind,
    envOverride: envOverrideName !== null,
    envOverrideName,
    hasCredentialStoreLogin: githubCli.hasCredentialStoreLogin,
  };
}
