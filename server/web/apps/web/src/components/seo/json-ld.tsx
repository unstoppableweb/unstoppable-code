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

export function MarketingLandingJsonLd({
  brand,
  download,
  faq,
}: {
  brand: WebBrandRuntime;
  download?: MarketingDownloadConfig;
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
