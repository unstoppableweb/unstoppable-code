import type { JSX } from 'react';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import type { MarketplaceShareKind } from '@/lib/marketplace/marketplace-params';
import { buildMarketplaceShareSeo } from '@/lib/marketplace/marketplace-metadata';
import { getRequestOrigin } from '@/lib/request-origin';
import { RouteJsonLd } from './json-ld';

/** Only the backend's public/indexable projection may enter the page graph. */
export async function marketplaceShareJsonLd(
  brand: WebBrandRuntime,
  kind: MarketplaceShareKind,
  id: string,
): Promise<JSX.Element> {
  const seo = await buildMarketplaceShareSeo(
    { brand, origin: await getRequestOrigin() },
    kind,
    id,
  );
  return <RouteJsonLd entities={[seo.itemJsonLd]} />;
}
