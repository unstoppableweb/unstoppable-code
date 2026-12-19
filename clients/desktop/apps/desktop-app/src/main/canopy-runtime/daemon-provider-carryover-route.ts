import { CanopyClientError } from '@canopy/core-client';
import { canopyDaemonRefusal } from '@canopy/core-client/node';
import {
  isCanopyAnswer,
  isCanopyInvalidResult,
} from '@canopy/core-client/outcome';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  isProviderCarryoverProvider,
  type ProviderCarryoverSummary,
} from '@canopy/desktop-shared/types/provider-carryover';
import type {
  ConfigProviderCarryoverGetParams,
  ConfigProviderCarryoverGetResult,
} from '@canopy/protocol/canopy-core';
import {
  daemonConfigUpdateSession,
  type DaemonConfigUpdateClient,
} from './daemon-config-update-route';
import {
  daemonUnreachableReason,
  isElectronDaemonPreForwardRefusal,
  isElectronDaemonRefusal,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';

/*
 * Settings' provider carry-over summary on the daemon (CAN-9909): the query
 * goes out on main's `electron-main:config-updates` session, the one proven
 * peer session holding `core.config.write` (no new caller or connection).
 * Fails closed: with no daemon, an unreachable one, or one that does not
 * serve the summary, main refuses, typed and retryable, and reads nothing in
 * process. The daemon's launch environment is the single authority for the
 * provider folders it counts: the desktop launches it with the HOME,
 * Codex home and Cursor home main itself resolves (electron-daemon-host.ts).
 */

const OPERATION = 'core.config.providerCarryover.get';

type Provider = ConfigProviderCarryoverGetParams['provider'];

/** All hosts; Windows main is its daemon's proven peer (CAN-5771 D19). */
export const DAEMON_PROVIDER_CARRYOVER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface DaemonProviderCarryoverRouteOptions {
  /** Test seam; production reads the host. */
  readonly platform?: PlatformOperatingSystem | null;
  readonly reachable?: () => boolean;
  readonly session: () => Promise<DaemonConfigUpdateClient>;
  readonly unreachableReason: (error: unknown) => string | null;
}

export type DaemonProviderCarryoverRead = (
  provider: Provider,
  signal?: AbortSignal,
) => Promise<ConfigProviderCarryoverGetResult>;

/**
 * This host or the attached daemon serves no summary: refused, nothing
 * shown. The operation's declared code, so the refusal reads as this
 * operation's own `unavailable`.
 */
function refused(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.config.providerCarryover.unavailable',
    message,
    details: { effects: 'none' },
    retry: { kind: 'same_request' },
  });
}

/**
 * No daemon answered. Main's own refusal, never on the wire: a read, so
 * asking again is always safe, whether or not the query went out.
 */
function daemonUnavailable(
  reason: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.config.providerCarryover.daemonUnavailable',
      message:
        "The background service isn't available, so what carried over couldn't be counted. Try again in a moment.",
      details: { reason, effects: 'none' },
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
export function createDaemonProviderCarryoverRoute(
  options: DaemonProviderCarryoverRouteOptions,
): DaemonProviderCarryoverRead {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null && DAEMON_PROVIDER_CARRYOVER_PLATFORMS[platform] === true;
  return async (provider, signal) => {
    if (!selected)
      throw refused("This computer can't count what carried over here.");
    if (options.reachable?.() === false) throw daemonUnavailable('latched');
    let client: DaemonConfigUpdateClient;
    try {
      client = await options.session();
    } catch (error) {
      const reason = options.unreachableReason(error);
      if (reason !== null) throw daemonUnavailable(reason, error);
      // The connection service declined to attach (a hold or backoff), or
      // the daemon refused the attach for now (such as `peer_held` while a
      // handoff is pending), or the pool closed while attaching: nothing was
      // sent, and a later read may attach.
      if (
        isElectronDaemonRefusal(error) ||
        isElectronDaemonPreForwardRefusal(error) ||
        canopyDaemonRefusal(error) !== null
      )
        throw daemonUnavailable('refused', error);
      throw error instanceof CanopyClientError
        ? new CanopyOperationError(error.payload, error)
        : error;
    }
    // A daemon without the module (another build, or a graph that offers
    // main no `core.config.write`) serves no summary.
    if (!client.manifest.has('operations', OPERATION))
      throw refused(
        "The background service can't count what carried over in this build.",
      );
    if (client.signal.aborted) throw daemonUnavailable('closed');
    let result: ConfigProviderCarryoverGetResult;
    try {
      result = await client.query(
        OPERATION,
        { provider },
        signal ? { signal } : {},
      );
    } catch (error) {
      // The session's outbound guard refused before the send.
      if (isElectronDaemonRefusal(error))
        throw daemonUnavailable('refused', error);
      if (!(error instanceof CanopyClientError)) throw error;
      // The daemon's answer stands as sent, as do a result the client
      // refused against the schema (a defect, even if the connection closed
      // afterwards) and the caller's cancel.
      if (isCanopyAnswer(error) || isCanopyInvalidResult(error))
        throw new CanopyOperationError(error.payload, error);
      if (signal?.aborted) throw new CanopyOperationError(error.payload, error);
      // Sent, then the session closed or the reply was lost: an outage.
      if (client.signal.aborted || error.payload.kind === 'unavailable')
        throw daemonUnavailable('connection_lost', error);
      throw new CanopyOperationError(error.payload, error);
    }
    // Only this provider's count; the schema cannot tie the two together.
    if (result.provider !== provider)
      throw new CanopyOperationError({
        kind: 'internal',
        message: 'The background service answered for another provider.',
        retry: { kind: 'never' },
      });
    return result;
  };
}

let route: DaemonProviderCarryoverRead | undefined;

/**
 * `settings:provider-carryover` (CAN-3701): the summary under a provider's
 * sign-in, from the daemon only. Loaded lazily by the Settings handler.
 */
export function readProviderCarryoverFromDaemon(
  provider: unknown,
): Promise<ProviderCarryoverSummary> {
  if (!isProviderCarryoverProvider(provider))
    return Promise.reject(
      new Error('Unknown provider for carry-over summary.'),
    );
  route ??= createDaemonProviderCarryoverRoute({
    reachable: () => !getElectronDaemonHealth().isLatched(),
    session: daemonConfigUpdateSession,
    unreachableReason: daemonUnreachableReason,
  });
  return route(provider);
}
