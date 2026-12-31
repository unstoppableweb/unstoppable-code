import type { CanopyClientQueryOptions } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { DAEMON_OPERATION_LEDGER_PLATFORMS } from '@canopy/core-runtime/node/operations/ledger-path';
import type {
  CoreOperationListParams,
  CoreOperationListResult,
} from '@canopy/protocol/canopy-core';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';

/**
 * Electron main's operation list reads on the daemon (CAN-9238). Where the
 * daemon holds the operation ledger, main's transient-retry readers send
 * `core.operation.list` on main's own peer session instead of reading the
 * ledger over the owner connection. A host that isn't selected, a daemon
 * latched or found unreachable before the send, or one that doesn't offer the
 * operation reads in process. Once the query is sent, its failure is the
 * answer: nothing is read again in process.
 */

const LIST = 'core.operation.list';

export interface DaemonOperationListClient {
  readonly query: ElectronDaemonClient['query'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonOperationListRouteOptions {
  /** The host's platform; defaults to this host's. */
  readonly platform?: PlatformOperatingSystem | null;
  /** Where the daemon holds the operation ledger; defaults to the compiled table. */
  readonly platforms?: Readonly<Record<PlatformOperatingSystem, boolean>>;
  /** False while the daemon is latched unreachable: no attach is tried. */
  readonly reachable?: () => boolean;
  /** Main's own session; throws an unreachable daemon as such. */
  readonly session: () => Promise<DaemonOperationListClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
}

export interface DaemonOperationListRoute {
  /** The daemon's page, or null when nothing was sent and the caller reads in process. */
  list(
    params: CoreOperationListParams,
    options?: CanopyClientQueryOptions,
  ): Promise<CoreOperationListResult | null>;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Constructing the route makes no daemon contact. */
export function createDaemonOperationListRoute(
  options: DaemonOperationListRouteOptions,
): DaemonOperationListRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const platforms = options.platforms ?? DAEMON_OPERATION_LEDGER_PLATFORMS;
  const selected = platform !== null && platforms[platform] === true;
  return {
    async list(params, queryOptions) {
      if (!selected || options.reachable?.() === false) return null;
      let client: DaemonOperationListClient;
      try {
        client = await options.session();
      } catch (error) {
        const reason = options.unreachableReason(error);
        if (reason === null) throw error;
        options.onFallback?.(reason);
        return null;
      }
      if (!client.manifest.has('operations', LIST)) return null;
      return client.query(LIST, params, queryOptions);
    },
  };
}

let active: DaemonOperationListRoute | null = null;

/** Composition owns the route; an older registration cannot clear a newer one. */
export function registerDaemonOperationListRoute(
  route: DaemonOperationListRoute,
): () => void {
  active = route;
  return (): void => {
    if (active === route) active = null;
  };
}

/** The registered route's answer, or null to read in process. */
export function routeOperationList(
  params: CoreOperationListParams,
): Promise<CoreOperationListResult | null> {
  return active ? active.list(params) : Promise.resolve(null);
}
