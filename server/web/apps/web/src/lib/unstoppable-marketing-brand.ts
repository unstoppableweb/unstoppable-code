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
