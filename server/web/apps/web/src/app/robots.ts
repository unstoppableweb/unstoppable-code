import type { MetadataRoute } from 'next';
import { headers } from 'next/headers';
import { resolveBrandForCurrentHeaders } from '@/lib/brand';
import { getRequestOrigin } from '@/lib/request-origin';
import { preferredMarketingOrigin } from '@/lib/marketing-domain';
import { siteCanonicalOrigin } from '@/lib/seo/site-origin';
import {
  buildRobotsPolicy,
  isSearchIndexingEnabled,
} from '@/lib/robots-policy';

/**
 * `/robots.txt`. Thin adapter over the pure policy in `@/lib/robots-policy`.
 *
 * The rules are identical on every brand hostname, but the `Sitemap:` line must
 * be an absolute URL. Known production marketing aliases nominate the configured
 * root sitemap, just as sitemap.xml and llms.txt do. Other brands and local or
 * staging requests retain their existing request origin.
 *
 * `force-dynamic` keeps both the env read and the host read at request time
 * rather than baking one brand's values into the standalone image. A host that
 * resolves no brand still gets the policy, on its request origin.
 */
export const dynamic = 'force-dynamic';

export default async function robots(): Promise<MetadataRoute.Robots> {
  return buildRobotsPolicy({
    indexingEnabled: isSearchIndexingEnabled(),
    origin: preferredMarketingOrigin(
      await getRequestOrigin(),
      siteCanonicalOrigin(),
      resolveBrandForCurrentHeaders(await headers()),
    ),
  });
}
