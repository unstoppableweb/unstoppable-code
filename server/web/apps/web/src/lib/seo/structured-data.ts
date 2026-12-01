import type { WebBrandRuntime } from '@canopy/protocol/brand';
import type { DesktopDownloadInfo } from '@/lib/desktop-download-service';
import type { MarkdownFaqEntry } from '@/lib/markdown-content/content-schema';
import {
  buildMarkdownFaqJsonLd,
  serializeMarkdownJsonLd,
} from '@/lib/markdown-content/content-jsonld';
import { licenseUrlFor, sourceRepositoryFor } from '@/lib/marketing-surface';
import {
  appCanonicalUrl,
  siteCanonicalUrl,
  type CanonicalScope,
} from '@/lib/seo/site-origin';

export type JsonLdValue =
  | string
  | number
  | boolean
  | null
  | JsonLdObject
  | readonly JsonLdValue[];
export interface JsonLdObject {
  readonly [key: string]: JsonLdValue;
}

const CONTEXT = 'https://schema.org';

/** A single identity for the brand across pages; no request-host input. */
export function buildOrganizationJsonLd(brand: WebBrandRuntime): JsonLdObject {
  const root = siteCanonicalUrl('/');
  const sourceRepository = sourceRepositoryFor(brand);
  return {
    '@context': CONTEXT,
    '@type': 'Organization',
    '@id': `${root}#organization`,
    name: brand.displayName,
    url: root,
    ...(sourceRepository ? { sameAs: [sourceRepository.url] } : {}),
  };
}

export function buildWebSiteJsonLd(brand: WebBrandRuntime): JsonLdObject {
  const root = siteCanonicalUrl('/');
  return {
    '@context': CONTEXT,
    '@type': 'WebSite',
    '@id': `${root}#website`,
    name: brand.web.title,
    url: root,
    publisher: { '@id': `${root}#organization` },
  };
}

/** Only current, displayed prices should be passed by the pricing route. */
export interface PublicSoftwareOffer {
  name: string;
  price: number;
  priceCurrency: string;
  canonicalPath: string;
}

export function buildSoftwareApplicationJsonLd(input: {
  brand: WebBrandRuntime;
  downloads?: DesktopDownloadInfo | null;
  /** The rendered public download destination, when available. */
  downloadPath?: string;
  offers?: readonly PublicSoftwareOffer[];
}): JsonLdObject {
  const root = siteCanonicalUrl('/');
  const platforms = input.downloads?.platforms;
  const operatingSystem = [
    ...(platforms?.macArm64 || platforms?.macIntel ? ['macOS'] : []),
    ...(platforms?.windowsX64 ? ['Windows'] : []),
    ...(platforms?.linuxX64 ? ['Linux'] : []),
  ];
  const offers = (input.offers ?? [])
    .filter(
      (offer) =>
        offer.name.trim() &&
        Number.isFinite(offer.price) &&
        offer.price >= 0 &&
        /^[A-Z]{3}$/.test(offer.priceCurrency),
    )
    .map(
      (offer): JsonLdObject => ({
        '@type': 'Offer',
        name: offer.name,
        price: offer.price,
        priceCurrency: offer.priceCurrency,
        url: siteCanonicalUrl(offer.canonicalPath),
      }),
    );
  // Source-code semantics come only from the brand's declared repository.
  const sourceRepository = sourceRepositoryFor(input.brand);
  const sourceCode: JsonLdObject = sourceRepository
    ? {
        license: licenseUrlFor(sourceRepository.license),
        isBasedOn: {
          '@type': 'SoftwareSourceCode',
          codeRepository: sourceRepository.url,
          license: licenseUrlFor(sourceRepository.license),
        },
      }
    : {};
  return {
    '@context': CONTEXT,
    '@type': 'SoftwareApplication',
    '@id': `${root}#software`,
    name: input.brand.web.title,
    description: input.brand.web.description,
    url: root,
    publisher: { '@id': `${root}#organization` },
    ...(operatingSystem.length ? { operatingSystem } : {}),
    ...(input.downloadPath && operatingSystem.length
      ? { downloadUrl: siteCanonicalUrl(input.downloadPath) }
      : {}),
    ...(offers.length ? { offers } : {}),
    ...sourceCode,
  };
}

export function buildWebPageJsonLd(input: {
  canonicalPath: string;
  canonicalScope?: CanonicalScope;
  name: string;
  description?: string;
  type?: 'WebPage' | 'AboutPage' | 'CollectionPage';
}): JsonLdObject {
  const canonicalUrl =
    input.canonicalScope === 'app' ? appCanonicalUrl : siteCanonicalUrl;
  const canonical = canonicalUrl(input.canonicalPath);
  return {
    '@context': CONTEXT,
    '@type': input.type ?? 'WebPage',
    '@id': `${canonical}#webpage`,
    url: canonical,
    name: input.name,
    isPartOf: { '@id': `${canonicalUrl('/')}#website` },
    ...(input.description ? { description: input.description } : {}),
  };
}

/** Inputs must come from the same visible FAQ list as the page. */
export function buildFaqPageJsonLd(
  entries: readonly MarkdownFaqEntry[],
): JsonLdObject | undefined {
  const faq = entries.filter(
    (entry) => entry.question.trim() && entry.answer.trim(),
  );
  return buildMarkdownFaqJsonLd({ faq });
}

export interface PublicStructuredDataItem {
  name: string;
  canonicalPath: string;
}

export function buildBreadcrumbJsonLd(
  items: readonly PublicStructuredDataItem[],
  canonicalScope: CanonicalScope = 'marketing',
): JsonLdObject | undefined {
  if (!items.length) return undefined;
  const canonicalUrl =
    canonicalScope === 'app' ? appCanonicalUrl : siteCanonicalUrl;
  return {
    '@context': CONTEXT,
    '@type': 'BreadcrumbList',
    itemListElement: items.map(
      (item, index): JsonLdObject => ({
        '@type': 'ListItem',
        position: index + 1,
        name: item.name,
        item: canonicalUrl(item.canonicalPath),
      }),
    ),
  };
}

/** Reuse the visible feature/archive list rather than generating SEO-only items. */
export function buildItemListJsonLd(
  items: readonly PublicStructuredDataItem[],
): JsonLdObject | undefined {
  if (!items.length) return undefined;
  return {
    '@context': CONTEXT,
    '@type': 'ItemList',
    itemListElement: items.map(
      (item, index): JsonLdObject => ({
        '@type': 'ListItem',
        position: index + 1,
        name: item.name,
        url: siteCanonicalUrl(item.canonicalPath),
      }),
    ),
  };
}

/** Accept only the public projection; callers must establish profile eligibility. */
export function buildProfilePageJsonLd(input: {
  eligible: boolean;
  canonicalPath: string;
  canonicalScope?: CanonicalScope;
  name: string;
  bio?: string | null;
  imageUrl?: string | null;
}): JsonLdObject | undefined {
  if (!input.eligible || !input.name.trim()) return undefined;
  const canonicalUrl =
    input.canonicalScope === 'app' ? appCanonicalUrl : siteCanonicalUrl;
  const canonical = canonicalUrl(input.canonicalPath);
  let image: string | undefined;
  if (input.imageUrl) {
    try {
      const url = new URL(input.imageUrl, canonicalUrl('/'));
      if (
        (url.protocol === 'https:' || url.protocol === 'http:') &&
        !url.username &&
        !url.password
      )
        image = url.toString();
    } catch {
      // A malformed optional public image does not invalidate the profile.
    }
  }
  return {
    '@context': CONTEXT,
    '@type': 'ProfilePage',
    '@id': `${canonical}#webpage`,
    url: canonical,
    mainEntity: {
      '@type': 'Person',
      '@id': `${canonical}#person`,
      name: input.name,
      url: canonical,
      ...(input.bio ? { description: input.bio } : {}),
      ...(image ? { image } : {}),
    },
  };
}

/** Details without server-owned public data must omit their entity. */
export function buildMarketplaceItemJsonLd(input: {
  public: boolean;
  canonicalPath: string;
  /** Hosted item detail uses the validated request origin. */
  origin?: URL;
  name: string;
  description?: string;
  /** Source-code semantics must be supported by the rendered offering. */
  type: 'CreativeWork' | 'SoftwareSourceCode';
}): JsonLdObject | undefined {
  if (!input.public || !input.name.trim()) return undefined;
  const canonical = appCanonicalUrl(input.canonicalPath, input.origin);
  return {
    '@context': CONTEXT,
    '@type': input.type,
    '@id': `${canonical}#item`,
    url: canonical,
    name: input.name,
    ...(input.description ? { description: input.description } : {}),
  };
}

/** Same safe embedding contract as existing blog/support JSON-LD. */
export function serializeJsonLd(
  value: JsonLdObject | readonly JsonLdObject[],
): string {
  return serializeMarkdownJsonLd(value);
}
