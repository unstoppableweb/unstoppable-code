import type { JSX } from 'react';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import type { MarketingDownloadConfig } from '@/lib/marketing-download-config';
import {
  buildFaqPageJsonLd,
  buildOrganizationJsonLd,
  buildSoftwareApplicationJsonLd,
  buildWebSiteJsonLd,
  serializeJsonLd,
  type JsonLdObject,
} from '@/lib/seo/structured-data';

/**
 * Route-level structured data. Render from the route's server component with
 * entities built from the same public data the page shows; omitted entities
 * (`undefined`) are dropped so a route never emits an empty graph.
 *
 * `serializeJsonLd` escapes `<`, so a hostile string containing `</script>`
 * cannot close the element early.
 */
export function RouteJsonLd({
  entities,
}: {
  entities: readonly (JsonLdObject | undefined)[];
}): JSX.Element | null {
  const present = entities.filter(
    (entity): entity is JsonLdObject => entity !== undefined,
  );
  if (!present.length) return null;
  return (
    <script
      data-testid="route-structured-data"
      dangerouslySetInnerHTML={{ __html: serializeJsonLd(present) }}
      type="application/ld+json"
    />
  );
}

/**
 * Organization, WebSite, and SoftwareApplication for a marketing landing,
 * plus FAQPage when the route renders that exact FAQ list. Operating systems
 * come only from the server-resolved public release, so an unavailable build
 * is never claimed.
 */
export function MarketingLandingJsonLd({
  brand,
  download,
  faq,
}: {
  brand: WebBrandRuntime;
  download?: MarketingDownloadConfig;
  /** The visible FAQ entries; omit when the route shows none. */
  faq?: readonly { question: string; answer: string }[];
}): JSX.Element | null {
  const downloads =
    download?.initialDownloads?.stream === 'stable'
      ? download.initialDownloads
      : null;
  return (
    <RouteJsonLd
      entities={[
        buildOrganizationJsonLd(brand),
        buildWebSiteJsonLd(brand),
        buildSoftwareApplicationJsonLd({
          brand,
          downloads,
          downloadPath: '/download',
        }),
        faq ? buildFaqPageJsonLd(faq) : undefined,
      ]}
    />
  );
}
