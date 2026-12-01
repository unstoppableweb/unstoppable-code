import { marketplaceSourcesPath } from '@/components/remote-control/plugins/marketplace-tabs';
import { redirect } from 'next/navigation';
import type { MarketplaceSearchParams } from '@/lib/marketplace/marketplace-params';
import type { Metadata } from 'next';
import { RemoteControlMarketplaceSourcesPage } from '@/components/remote-control/plugins/remote-control-marketplace-sources-page';
import { requireMarketplaceSourcesAccess } from './sources-access';

export const metadata: Metadata = { title: 'Marketplaces' };

/** The Marketplace's Marketplaces tab: the account's plugin sources. */
export default async function PortalMarketplaceSourcesRoute({
  searchParams,
}: {
  searchParams?: Promise<MarketplaceSearchParams>;
} = {}) {
  const { sharedAgentsEnabled } = await requireMarketplaceSourcesAccess();
  const params = await searchParams;
  const catalogQuery =
    typeof params?.catalogQuery === 'string'
      ? params.catalogQuery.trim().slice(0, 100)
      : '';
  if (params && Object.keys(params).some((key) => key !== 'catalogQuery'))
    redirect(marketplaceSourcesPath(catalogQuery));
  return (
    <RemoteControlMarketplaceSourcesPage
      sharedAgentsEnabled={sharedAgentsEnabled}
      {...(catalogQuery ? { catalogQuery } : {})}
    />
  );
}
