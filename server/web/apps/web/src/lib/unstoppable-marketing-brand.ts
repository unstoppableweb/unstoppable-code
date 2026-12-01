import { notFound } from 'next/navigation';
import { getMarketingContent } from '@/content/unstoppable-product-pages';
import { getBrandForCurrentRequest } from '@/lib/brand';
import {
  hasMarketingSurface,
  type MarketingSurfaceBrand,
} from '@/lib/marketing-surface';

export {
  hasMarketingSurface,
  type MarketingSurfaceBrand,
} from '@/lib/marketing-surface';

/**
 * Resolve the request brand for pages backed by a declared marketing corpus.
 *
 * Two independent conditions must hold, because they mean different things:
 *
 * 1. `hasMarketingSurface(brand)` — the brand declares the marketing chrome
 *    destinations (`web.marketing`).
 * 2. `getMarketingContent(brand.id)` — the brand actually owns a marketing copy
 *    corpus.
 *
 * The hosted web app serves multiple branded hostnames, so these routes fail
 * closed instead of leaking one brand's copy and destinations to another. A
 * brand that opts into the chrome but ships no corpus gets a 404 here rather
 * than silently inheriting another brand's landing copy.
 */
export async function requireMarketingBrandForCurrentRequest(): Promise<MarketingSurfaceBrand> {
  const brand = await getBrandForCurrentRequest();
  if (!hasMarketingSurface(brand)) {
    notFound();
  }
  if (getMarketingContent(brand.id) === undefined) {
    notFound();
  }
  return brand;
}
