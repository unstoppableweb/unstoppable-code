import type { MetadataRoute } from 'next';
import { getMarketingContent } from '@/content/unstoppable-product-pages';
import {
  getBrandForCurrentRequest,
  isMarketingSwitchedOffFor,
} from '@/lib/brand';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { buildMarketingSitemap } from '@/lib/marketing-sitemap';
import { getRequestOrigin } from '@/lib/request-origin';
import { isSearchIndexingEnabled } from '@/lib/robots-policy';
import { blogSitemapPaths } from '@/lib/blog/blog-corpus';
import { supportSitemapPaths } from '@/lib/support/support-corpus';

export const dynamic = 'force-dynamic';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  if (!isSearchIndexingEnabled()) return [];

  const brand = await getBrandForCurrentRequest();
  if (isMarketingSwitchedOffFor(brand.id)) {
    const origin = await getRequestOrigin();
    return ['/terms', '/privacy'].map((path) => ({
      url: new URL(path, origin).toString(),
      changeFrequency: 'monthly',
      priority: 0.3,
    }));
  }
  if (!hasMarketingSurface(brand)) return [];

  const content = getMarketingContent(brand.id);
  if (content === undefined) return [];

  const origin = await getRequestOrigin();
  return buildMarketingSitemap(content, origin, {
    brand,
    blogPaths: blogSitemapPaths(),
    supportPaths: supportSitemapPaths(),
  });
}
