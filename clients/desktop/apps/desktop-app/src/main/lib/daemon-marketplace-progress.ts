import { randomUUID } from 'node:crypto';
import type { MarketplaceProgressRelay } from '@canopy/core-runtime/node/catalog/marketplace-progress';
import {
  daemonPluginWriteRoute,
  marketplaceProgressRelay as relay,
  type DaemonPluginWriteRoute,
} from './daemon-plugin-write-route';

export const marketplaceRefreshState = (): ReturnType<
  MarketplaceProgressRelay['refreshState']
> => relay.refreshState();

export function runMarketplaceWrite<T>(
  write: (
    route: Pick<
      DaemonPluginWriteRoute,
      'addMarketplace' | 'refreshMarketplaces'
    >,
    idempotencyKey: string,
  ) => Promise<T>,
): Promise<T> {
  return write(daemonPluginWriteRoute, randomUUID());
}
