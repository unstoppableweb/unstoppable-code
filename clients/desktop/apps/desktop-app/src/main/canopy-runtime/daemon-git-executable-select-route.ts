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

/*
 * Settings' Browse for Git on the daemon (CAN-9912): the daemon validates and
 * saves the chosen file, sent on main's `electron-main:config-updates`
 * session (no new caller or connection). Fails closed: main never validates
 * or saves it.
 */

const OPERATION = 'core.config.gitExecutable.select';

/** All hosts; Windows main is its daemon's proven peer (CAN-5771 D19). */
export const DAEMON_GIT_EXECUTABLE_SELECT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface DaemonGitExecutableSelectRouteOptions {
  /** Test seam; production reads the host. */
  readonly platform?: PlatformOperatingSystem | null;
  readonly reachable?: () => boolean;
  readonly session: () => Promise<DaemonConfigUpdateClient>;
  readonly unreachableReason: (error: unknown) => string | null;
}

export type DaemonGitExecutableSelect = (
  candidate: string,
  signal?: AbortSignal,
) => Promise<ConfigGitExecutableSelectResult>;

/** This host or daemon serves no Browse: refused before any send. */
function refused(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.config.gitExecutable.unavailable',
    message,
    details: { effects: 'none' },
    retry: { kind: 'same_request' },
  });
}

/**
 * The connection dropped after the send: the daemon may have saved the
 * choice. Saving the same validated path again has the same effect, so the
 * same Browse may be retried. Main's own refusal, as `daemonUnavailable` is
 * (review Run 1): never on the wire, presented as background service
 * unavailable.
 */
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

/** Constructing the route makes no daemon contact. */
export function createDaemonGitExecutableSelectRoute(
  options: DaemonGitExecutableSelectRouteOptions,
): DaemonGitExecutableSelect {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null &&
    DAEMON_GIT_EXECUTABLE_SELECT_PLATFORMS[platform] === true;
  return async (candidate, signal) => {
    if (!selected)
      throw refused("This computer can't change the Git executable here.");
    if (options.reachable?.() === false) throw daemonUnavailable('latched');
    let client: DaemonConfigUpdateClient;
    try {
      client = await options.session();
    } catch (error) {
      const reason = options.unreachableReason(error);
      if (reason !== null) throw daemonUnavailable(reason, error);
      // The connection service declined to attach (a hold or backoff).
      if (isElectronDaemonRefusal(error))
        throw daemonUnavailable('refused', error);
      throw error instanceof CanopyClientError
        ? new CanopyOperationError(error.payload, error)
        : error;
    }
    // A daemon that doesn't own preferences, or another build's, serves none.
    if (!client.manifest.has('operations', OPERATION))
      throw refused(
        "The background service can't change the Git executable in this build.",
      );
    // Closed before the send (review Run 3): the call would not be sent.
    if (client.signal.aborted) throw daemonUnavailable('closed');
    let result: unknown;
    try {
      result = await client.instruction(
        OPERATION,
        { candidate },
        signal ? { signal } : {},
      );
    } catch (error) {
      // The session's outbound guard refused before the send: nothing sent.
      if (isElectronDaemonRefusal(error))
        throw daemonUnavailable('refused', error);
      if (!(error instanceof CanopyClientError)) throw error;
      // The daemon's answer stands as sent, as does the caller's cancel.
      if (isCanopyAnswer(error) || signal?.aborted)
        throw new CanopyOperationError(error.payload, error);
      // Sent, then lost, cut off or reset, whatever its kind: possibly saved.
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

/** The production route; loaded lazily by the Browse handler. */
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
