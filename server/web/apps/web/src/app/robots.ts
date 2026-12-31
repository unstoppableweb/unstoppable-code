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
