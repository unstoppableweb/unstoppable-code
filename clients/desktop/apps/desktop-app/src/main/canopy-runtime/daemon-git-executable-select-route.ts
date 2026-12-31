import { CanopyClientError } from '@canopy/core-client';
import { isCanopyAnswer } from '@canopy/core-client/outcome';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  ConfigGitExecutableSelectResultSchema,
  type ConfigGitExecutableSelectResult,
} from '@canopy/protocol/canopy-core';
import {
  daemonConfigUpdateSession,
  type DaemonConfigUpdateClient,
} from './daemon-config-update-route';
import {
  daemonUnreachableReason,
  isElectronDaemonRefusal,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { gitExecutableDaemonUnavailable as daemonUnavailable } from '../lib/git-executable';

const OPERATION = 'core.config.gitExecutable.select';

export const DAEMON_GIT_EXECUTABLE_SELECT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface DaemonGitExecutableSelectRouteOptions {
  readonly reachable: () => boolean;
  readonly session: () => Promise<DaemonConfigUpdateClient>;
  readonly unreachableReason: (error: unknown) => string | null;
}

export type DaemonGitExecutableSelect = (
  candidate: string,
  signal?: AbortSignal,
) => Promise<ConfigGitExecutableSelectResult>;

function refused(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.config.gitExecutable.unavailable',
    message,
    details: { effects: 'none' },
    retry: { kind: 'same_request' },
  });
}

function outcomeUnknown(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.config.gitExecutable.daemonOutcomeUnknown',
      message:
        'The background service stopped answering, so the Git executable may not have changed. Try again in a moment.',
      details: { effects: 'unknown' },
      retry: { kind: 'same_request' },
    },
    cause,
  );
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function createDaemonGitExecutableSelectRoute(
  options: DaemonGitExecutableSelectRouteOptions,
): DaemonGitExecutableSelect {
  const platform = hostPlatform();
  const selected =
    platform !== null &&
    DAEMON_GIT_EXECUTABLE_SELECT_PLATFORMS[platform] === true;
  return async (candidate, signal) => {
    if (!selected)
      throw refused("This computer can't change the Git executable here.");
    if (!options.reachable()) throw daemonUnavailable('latched');
    let client: DaemonConfigUpdateClient;
    try {
      client = await options.session();
    } catch (error) {
      const reason = options.unreachableReason(error);
      if (reason !== null) throw daemonUnavailable(reason, error);
      if (isElectronDaemonRefusal(error))
        throw daemonUnavailable('refused', error);
      throw error instanceof CanopyClientError
        ? new CanopyOperationError(error.payload, error)
        : error;
    }
    if (!client.manifest.has('operations', OPERATION))
      throw refused(
        "The background service can't change the Git executable in this build.",
      );
    if (client.signal.aborted) throw daemonUnavailable('closed');
    let result: unknown;
    try {
      result = await client.instruction(
        OPERATION,
        { candidate },
        signal ? { signal } : {},
      );
    } catch (error) {
      if (isElectronDaemonRefusal(error))
        throw daemonUnavailable('refused', error);
      if (!(error instanceof CanopyClientError)) throw error;
      if (isCanopyAnswer(error) || signal?.aborted)
        throw new CanopyOperationError(error.payload, error);
      throw outcomeUnknown(error);
    }
    const parsed = ConfigGitExecutableSelectResultSchema.safeParse(result);
    if (!parsed.success)
      throw new CanopyOperationError({
        kind: 'internal',
        message: 'The background service returned an unreadable response.',
        retry: { kind: 'never' },
      });
    return parsed.data;
  };
}

let route: DaemonGitExecutableSelect | undefined;

export function selectGitExecutableInDaemon(
  candidate: string,
  signal?: AbortSignal,
): Promise<ConfigGitExecutableSelectResult> {
  route ??= createDaemonGitExecutableSelectRoute({
    reachable: () => !getElectronDaemonHealth().isLatched(),
    session: daemonConfigUpdateSession,
    unreachableReason: daemonUnreachableReason,
  });
  return route(candidate, signal);
}
