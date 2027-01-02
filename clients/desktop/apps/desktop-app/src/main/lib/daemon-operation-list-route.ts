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

const LIST = 'core.operation.list';

export interface DaemonOperationListClient {
  readonly query: ElectronDaemonClient['query'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonOperationListRouteOptions {
  readonly platform?: PlatformOperatingSystem | null;
  readonly platforms?: Readonly<Record<PlatformOperatingSystem, boolean>>;
  readonly reachable?: () => boolean;
  readonly session: () => Promise<DaemonOperationListClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
}

export type DaemonOperationListAnswer =
  | { readonly state: 'listed'; readonly page: CoreOperationListResult }
  | { readonly state: 'unserved' }
  | { readonly state: 'unreachable' };

export interface DaemonOperationListRoute {
  ask(params: CoreOperationListParams): Promise<DaemonOperationListAnswer>;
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

export function createDaemonOperationListRoute(
  options: DaemonOperationListRouteOptions,
): DaemonOperationListRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const platforms = options.platforms ?? DAEMON_OPERATION_LEDGER_PLATFORMS;
  const selected = platform !== null && platforms[platform] === true;
  const ask = async (
    params: CoreOperationListParams,
    queryOptions?: CanopyClientQueryOptions,
  ): Promise<DaemonOperationListAnswer> => {
    if (!selected) return { state: 'unserved' };
    if (options.reachable?.() === false) return { state: 'unreachable' };
    let client: DaemonOperationListClient;
    try {
      client = await options.session();
    } catch (error) {
      const reason = options.unreachableReason(error);
      if (reason === null) throw error;
      options.onFallback?.(reason);
      return { state: 'unreachable' };
    }
    if (!client.manifest.has('operations', LIST)) return { state: 'unserved' };
    return {
      state: 'listed',
      page: await client.query(LIST, params, queryOptions),
    };
  };
  return {
    ask,
    async list(params, queryOptions) {
      const answer = await ask(params, queryOptions);
      return answer.state === 'listed' ? answer.page : null;
    },
  };
}

let active: DaemonOperationListRoute | null = null;

export function registerDaemonOperationListRoute(
  route: DaemonOperationListRoute,
): () => void {
  active = route;
  return (): void => {
    if (active === route) active = null;
  };
}

export function routeOperationList(
  params: CoreOperationListParams,
): Promise<CoreOperationListResult | null> {
  return active ? active.list(params) : Promise.resolve(null);
}

export function askOperationList(
  params: CoreOperationListParams,
): Promise<DaemonOperationListAnswer> {
  return active ? active.ask(params) : Promise.resolve({ state: 'unserved' });
}
