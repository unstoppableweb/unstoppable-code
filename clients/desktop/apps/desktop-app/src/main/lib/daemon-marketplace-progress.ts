import { randomUUID } from 'node:crypto';
import {
  MarketplaceProgressRelay,
  type MarketplaceProgressClient,
} from '@canopy/core-runtime/node/catalog/marketplace-progress';
import type { CatalogMarketplaceOperationProgress } from '@canopy/protocol/canopy-core';
import {
  daemonPluginWriteRoute,
  type DaemonPluginWriteRoute,
} from './daemon-plugin-write-route';

/** The write route and stream must use the same proven desktop session. */
export type MarketplaceSession = () => Promise<{
  client: MarketplaceProgressClient;
  signal: AbortSignal;
  writes: Pick<
    DaemonPluginWriteRoute,
    'addMarketplace' | 'refreshMarketplaces'
  >;
}>;

const relay = new MarketplaceProgressRelay();
export const marketplaceRefreshState = (): ReturnType<
  MarketplaceProgressRelay['refreshState']
> => relay.refreshState();

export async function runMarketplaceWrite<T>(
  session: MarketplaceSession | undefined,
  operation: 'add' | 'refresh',
  onProgress: (progress: CatalogMarketplaceOperationProgress) => void,
  write: (
    route: Pick<
      DaemonPluginWriteRoute,
      'addMarketplace' | 'refreshMarketplaces'
    >,
    idempotencyKey: string,
  ) => Promise<T>,
): Promise<T> {
  const operationId = randomUUID();
  if (!session) return write(daemonPluginWriteRoute, operationId);
  const { client, signal, writes } = await session();
  return relay.run({
    client,
    signal,
    operation,
    operationId,
    onProgress,
    send: () => write(writes, operationId),
  });
}
