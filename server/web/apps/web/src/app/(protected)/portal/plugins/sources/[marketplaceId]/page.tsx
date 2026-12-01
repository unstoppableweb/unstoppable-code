import type { MarketplaceSearchParams } from '@/lib/marketplace/marketplace-params';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { RemoteControlMarketplaceSourcesPage } from '@/components/remote-control/plugins/remote-control-marketplace-sources-page';
import { isUuid } from '@/lib/uuid';
import {
  requireMarketplaceSourcesAccess,
  marketplaceSourcePluginDestinations,
} from '../sources-access';

export const metadata: Metadata = { title: 'Marketplace' };

interface MarketplaceSourceRouteProps {
  params: Promise<{ marketplaceId: string }>;
  searchParams?: Promise<MarketplaceSearchParams>;
}

/**
 * One source's plugins. Reloads directly: the client reads the account's own
 * visible sources, so an inaccessible id renders the unavailable state and
 * never another account's data.
 */
export default async function PortalMarketplaceSourceRoute({
  params,
  searchParams,
}: MarketplaceSourceRouteProps) {
  const [{ marketplaceId }, { sharedAgentsEnabled }] = await Promise.all([
    params,
    requireMarketplaceSourcesAccess(),
  ]);
  // Cloud source ids are UUIDs; anything else cannot name a source.
  if (!isUuid(marketplaceId)) notFound();
  const pluginDestinations =
    await marketplaceSourcePluginDestinations(marketplaceId);
  const search = await searchParams;
  const filterText = (key: string): string =>
    typeof search?.[key] === 'string' ? search[key].slice(0, 100) : '';
  const catalogQuery =
    typeof search?.catalogQuery === 'string'
      ? search.catalogQuery.trim().slice(0, 100)
      : '';
  return (
    <RemoteControlMarketplaceSourcesPage
      key={marketplaceId}
      sourceId={marketplaceId}
      pluginDestinations={pluginDestinations}
      initialFilters={{
        query: filterText('sourceQuery'),
        category: filterText('sourceCategory') || null,
        author: filterText('sourceAuthor') || null,
      }}
      {...(catalogQuery ? { catalogQuery } : {})}
      sharedAgentsEnabled={sharedAgentsEnabled}
    />
  );
}
