import { headers } from 'next/headers';
import { buildBrandMetadata } from '@/lib/metadata';
import { productPageFaqs } from '@/lib/landing-copy';
import { siteCanonicalOrigin } from '@/lib/seo/site-origin';
import type { JSX } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { resolveMarketingDownloadConfig } from '@/lib/marketing-download-config';
import { UnstoppableProductPage } from '@/components/unstoppable-product-page';
import {
  getMarketingContent,
  type ProductPageDefinition,
} from '@/content/unstoppable-product-pages';
import { requireMarketingBrandForCurrentRequest } from '@/lib/unstoppable-marketing-brand';
import { RouteJsonLd } from '@/components/seo/json-ld';
import { buildFaqPageJsonLd } from '@/lib/seo/structured-data';
import { resolveProductMobileDownloads } from '@/lib/mobile/store-qr-codes';

type ProductPageParams = {
  params: Promise<{ productSlug: string }>;
};

/**
 * Resolve a product page by slug WITHOUT consulting the prototype chain.
 *
 * `productPages` is a plain object literal, so a bare `productPages[slug]` with
 * an unvalidated URL segment resolves inherited `Object.prototype` members:
 * `/products/constructor`, `/products/toString`, and `/products/__proto__` all
 * came back truthy, sailed past the `notFound()` guard, and then threw in the
 * renderer on `page.features[1]` — a 500 where the route's own contract says
 * 404. `Object.hasOwn` keeps the lookup to keys the corpus actually declares.
 */
function findProductPage(
  brandId: string,
  productSlug: string,
): ProductPageDefinition | undefined {
  const productPages = getMarketingContent(brandId)?.productPages;
  if (!productPages || !Object.hasOwn(productPages, productSlug)) {
    return undefined;
  }
  return productPages[productSlug];
}

// ---------------------------------------------------------------------------
// WHY THERE IS NO `generateStaticParams` HERE.
//
// These ~40 product pages are content-only and look like the textbook case for
// build-time static generation. They are not, and adding `generateStaticParams`
// would be inert rather than helpful — which is worse than leaving it out,
// because the export reads as "these are prerendered".
//
// `requireMarketingBrandForCurrentRequest()` resolves the brand from the
// request `Host` header. `apps/web` serves multiple branded hostnames from one
// deployment and each corpus-backed route must fail closed for a brand that
// does not own the marketing copy, so the brand is load-bearing for the entire
// response — including the 404 decision — and cannot be hoisted to build time.
// Reading `headers()` opts the segment into dynamic rendering, and Next honors
// that over `generateStaticParams`. Verified against Next 16.1.6 with a minimal
// two-route probe app: the route with `generateStaticParams` alone builds as
// `● (SSG)` with its params prerendered, while the otherwise-identical route
// that also awaits `headers()` builds as `ƒ (Dynamic)` and prerenders nothing.
//
// Making these static needs Cache Components (`cacheComponents: true` plus
// `use cache` around the brand-independent body and a Suspense boundary for the
// brand-dependent part). That is an app-wide rendering-model change for every
// route in `apps/web`, not a per-route fix, so it belongs in its own change.
// ---------------------------------------------------------------------------

export async function generateMetadata({
  params,
}: ProductPageParams): Promise<Metadata> {
  const { productSlug } = await params;
  const brand = await requireMarketingBrandForCurrentRequest();
  const page = findProductPage(brand.id, productSlug);
  if (!page) return {};
  return buildBrandMetadata({
    brand,
    origin: new URL(siteCanonicalOrigin()),
    absoluteTitle: true,
    title: page.seoTitle || page.title,
    description: page.seoDescription || page.subtitle,
    canonicalPath: `/products/${encodeURIComponent(page.slug)}`,
  });
}

export default async function ProductPage({
  params,
}: ProductPageParams): Promise<JSX.Element> {
  const { productSlug } = await params;
  const currentHeaders = await headers();
  // See `app/code/page.tsx`: the public chrome's primary CTA and sign-in
  // destination are both viewer-dependent, so they are resolved
  // through the shared `resolveMarketingChromeFlags` rather than guessed.
  const brand = await requireMarketingBrandForCurrentRequest();
  const page = findProductPage(brand.id, productSlug);
  if (!page) notFound();
  const [chrome, heroDownload, mobileDownloads] = await Promise.all([
    resolveMarketingChromeFlags(),
    resolveMarketingDownloadConfig(brand.displayName, brand, {
      userAgent: currentHeaders.get('user-agent'),
    }),
    resolveProductMobileDownloads(page, brand),
  ]);
  return (
    <>
      <RouteJsonLd
        entities={[buildFaqPageJsonLd(productPageFaqs(page, brand.web.title))]}
      />
      <UnstoppableProductPage
        nonce={currentHeaders.get('x-nonce') ?? undefined}
        defaultColorMode={brand.theme.defaultColorMode}
        productName={brand.web.title}
        demoUrl={brand.web.marketing?.demoUrl}
        autoActivateSignups={chrome.autoActivateSignups}
        heroDownload={heroDownload}
        pendingSession={chrome.pendingSession}
        signedIn={chrome.signedIn}
        mobileApps={brand.web.mobileApps}
        mobileDownloads={mobileDownloads}
        page={page}
      />
    </>
  );
}
