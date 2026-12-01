import type { MetadataRoute } from 'next';
import { isReleaseNotesEnabledForAnonymousVisitor } from '@/lib/feature-flags/release-notes';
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

/**
 * `/sitemap.xml`. Thin adapter over the pure builder in
 * `@/lib/marketing-sitemap`.
 *
 * Fails closed on the same two conditions as every corpus-backed marketing
 * route (see `@/lib/unstoppable-marketing-brand`): the request brand must
 * declare the marketing chrome AND own a marketing copy corpus. A brand that
 * fails either one gets an empty sitemap rather than another brand's URLs on
 * its own hostname.
 *
 * Also gated on `isSearchIndexingEnabled()`, which is the same fail-closed
 * switch `/robots.txt` uses. Staging and preview run on real, publicly
 * resolvable brand hostnames; publishing a sitemap of indexable URLs there
 * would contradict the `Disallow: /` those deployments serve.
 *
 * Under `CANOPY_WEB_MARKETING_SITE=off` (CAN-7958) a brand whose pack declares
 * a marketing block lists only Terms and Privacy, the legal pages that stay
 * served; a brand without one keeps its empty sitemap.
 *
 * `/changelog` is listed only for an enabled anonymous release-notes audience.
 * `/pricing` is not listed: it only redirects.
 *
 * `force-dynamic` because the brand and the absolute origin both come from the
 * request host — the same reason `app/robots.ts` is dynamic. It also keeps the
 * standalone image from baking one brand's sitemap in at build time.
 */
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

  const [origin, releaseNotesEnabled] = await Promise.all([
    getRequestOrigin(),
    isReleaseNotesEnabledForAnonymousVisitor(),
  ]);
  return buildMarketingSitemap(content, origin, {
    brand,
    releaseNotesEnabled,
    blogPaths: blogSitemapPaths(),
    supportPaths: supportSitemapPaths(),
  });
}
