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

/*
 * CAN-9912 L6: `settings:github-cli-status` reads core-daemon's bundled
 * `gh auth status --json hosts`. Main runs no GitHub CLI for it and reads
 * nothing in process when the daemon cannot answer: the failure passes
 * through, as `github:list-user-repos` does.
 */

const QUERY = 'core.integration.githubCli.status.read';

/** Where core-daemon answers the status: every desktop platform. */
export const DAEMON_GITHUB_CLI_STATUS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface GitHubCliStatusClient {
  readonly query: ElectronDaemonClient['query'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface GitHubCliStatusRoute {
  /** Main's session to core-daemon; its own peer session by default. */
  readonly client?: () => Promise<GitHubCliStatusClient>;
  /** Whether main has latched the daemon as unusable; the shared health by default. */
  readonly isLatched?: () => boolean;
  readonly platform?: () => PlatformOperatingSystem | null;
  /** Main's own environment; `process.env` by default. */
  readonly environment?: () => Readonly<Record<string, string | undefined>>;
}

/** The longest token variable the protocol carries; longer ones are left out. */
const MAX_TOKEN_LENGTH = 16_384;

/**
 * The github.com token variables Electron main was started with, which the
 * in-process check let `gh` read and the daemon's launch environment drops.
 * Read per call, so a later daemon (an attach or an owner handover) gets the
 * same view. Values cross only main's own proven peer session.
 */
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

/** Main's own session: the launching desktop's proven peer. */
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

/** How long main waits for the whole read: `gh` itself stops after 10 s. */
export const GITHUB_CLI_STATUS_REPLY_DEADLINE_MS = 20_000;

/** Settles with `step`, or rejects as soon as `signal` ends. */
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

/**
 * core-daemon's status. A latched, unreachable, unadvertising or silent
 * daemon is `unavailable`; the daemon's own failure is rethrown as it
 * answered. The caller's cancel or the deadline ends the wait.
 */
export async function readGitHubCliStatusInDaemon(
  route: GitHubCliStatusRoute = {},
  signal?: AbortSignal,
): Promise<CoreIntegrationGitHubCliStatusReadResult> {
  const platform = (route.platform ?? hostPlatform)();
  if (platform === null || !DAEMON_GITHUB_CLI_STATUS_PLATFORMS[platform])
    throw unavailable();
  const latched =
    route.isLatched ?? ((): boolean => getElectronDaemonHealth().isLatched());
  if (latched()) throw unavailable();
  const reply = new AbortController();
  const cancel = (): void => reply.abort(signal?.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const deadline = setTimeout(() => {
    reply.abort(new Error('The daemon did not answer in time.'));
  }, GITHUB_CLI_STATUS_REPLY_DEADLINE_MS);
  deadline.unref?.();
  try {
    let connected: GitHubCliStatusClient;
    try {
      connected = await untilAborted((route.client ?? session)(), reply.signal);
    } catch {
      throw unavailable();
    }
    if (!connected.manifest.has('operations', QUERY)) throw unavailable();
    return await untilAborted(
      connected.query(
        QUERY,
        githubCliStatusHandoff(
          (route.environment ?? ((): NodeJS.ProcessEnv => process.env))(),
        ),
        { signal: reply.signal },
      ),
      reply.signal,
    );
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', cancel);
  }
}

/**
 * What main hands the daemon for one status read: its github.com token
 * variables and its own GH_CONFIG_DIR, the profile its sign-in terminal and
 * token lookup use (Audit #434). A config directory that is not an absolute
 * path here, or is too long, is left out, so gh reads its default profile.
 */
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

/**
 * The legacy `settings:github-cli-status` response for the daemon's status,
 * with Electron main's old messages. `tokenSource` was the CLI's raw string,
 * which can name a host path and never crosses: an environment source keeps
 * its variable name and the keyring stays `keyring`, as before; a config file
 * or other source reads as its kind. No renderer reads `tokenSource`.
 */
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
