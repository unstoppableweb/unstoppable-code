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

const OPERATION = 'core.config.providerCarryover.get';

type Provider = ConfigProviderCarryoverGetParams['provider'];

export const DAEMON_PROVIDER_CARRYOVER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface DaemonProviderCarryoverRouteOptions {
  readonly reachable: () => boolean;
  readonly session: () => Promise<DaemonConfigUpdateClient>;
  readonly unreachableReason: (error: unknown) => string | null;
}

export type DaemonProviderCarryoverRead = (
  provider: Provider,
  signal?: AbortSignal,
) => Promise<ConfigProviderCarryoverGetResult>;

function refused(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.config.providerCarryover.unavailable',
    message,
    details: { effects: 'none' },
    retry: { kind: 'same_request' },
  });
}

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

export function createDaemonProviderCarryoverRoute(
  options: DaemonProviderCarryoverRouteOptions,
): DaemonProviderCarryoverRead {
  const platform = hostPlatform();
  const selected =
    platform !== null && DAEMON_PROVIDER_CARRYOVER_PLATFORMS[platform] === true;
  return async (provider, signal) => {
    if (!selected)
      throw refused("This computer can't count what carried over here.");
    if (!options.reachable()) throw daemonUnavailable('latched');
    let client: DaemonConfigUpdateClient;
    try {
      client = await options.session();
    } catch (error) {
      const reason = options.unreachableReason(error);
      if (reason !== null) throw daemonUnavailable(reason, error);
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
      if (isElectronDaemonRefusal(error))
        throw daemonUnavailable('refused', error);
      if (!(error instanceof CanopyClientError)) throw error;
      if (isCanopyAnswer(error) || isCanopyInvalidResult(error))
        throw new CanopyOperationError(error.payload, error);
      if (signal?.aborted) throw new CanopyOperationError(error.payload, error);
      if (client.signal.aborted || error.payload.kind === 'unavailable')
        throw daemonUnavailable('connection_lost', error);
      throw new CanopyOperationError(error.payload, error);
    }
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
