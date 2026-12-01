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
import { RouteJsonLd } from '@/components/seo/json-ld';
import { buildFaqPageJsonLd } from '@/lib/seo/structured-data';
import {
  getMarketingContent,
  type ProductPageDefinition,
} from '@/content/unstoppable-product-pages';
import { UNSTOPPABLE_FLAT_PRODUCT_SLUGS } from '@/content/unstoppable-product-slugs';
import { requireMarketingBrandForCurrentRequest } from '@/lib/unstoppable-marketing-brand';
import { resolveProductMobileDownloads } from '@/lib/mobile/store-qr-codes';

type UnstoppableProductRoute = {
  generateMetadata: () => Promise<Metadata>;
  Page: () => Promise<JSX.Element>;
};

/**
 * Widened on purpose: the exported constant is a readonly tuple of literals, so
 * `.includes(someString)` would not type-check against it.
 */
const FLAT_PRODUCT_SLUGS: readonly string[] = UNSTOPPABLE_FLAT_PRODUCT_SLUGS;

/**
 * Resolve a product page by slug WITHOUT consulting the prototype chain.
 *
 * Twin of `findProductPage` in `app/(marketing)/products/[productSlug]/page.tsx`, and
 * deliberately kept in step with it: `productPages` is a plain object literal,
 * so a bare `productPages[slug]` resolves inherited `Object.prototype` members
 * (`constructor`, `toString`, `__proto__`) as truthy, sails past the
 * `notFound()` guard, and then throws in the renderer — a 500 where the route's
 * own contract says 404.
 */
function findProductPage(
  brandId: string,
  slug: string,
): ProductPageDefinition | undefined {
  const productPages = getMarketingContent(brandId)?.productPages;
  if (!productPages || !Object.hasOwn(productPages, slug)) return undefined;
  return productPages[slug];
}

/**
 * Build the `generateMetadata` + default export pair for one flat top-level
 * product route (`/<slug>`, the compatibility shape for `/products/<slug>`).
 *
 * METADATA IS PER-REQUEST, NOT MODULE-SCOPE. This used to hand back a static
 * `metadata` object built from a hardcoded `getMarketingContent('unstoppable-code')`
 * while the page body resolved the request brand — so a second brand shipping
 * its own corpus would have served its own body copy under Unstoppable's
 * `<title>` and `<meta name="description">`. `apps/web` serves several branded
 * hostnames from one deployment, so the brand is load-bearing for the head as
 * much as for the body. This mirrors `app/(marketing)/products/[productSlug]/page.tsx`,
 * which resolves the brand in both `generateMetadata` and the page component.
 *
 * The slug guard stays module-scope and stays a `throw`: the 24 route files
 * hard-code their own slug, so an unknown one is an authoring mistake that must
 * fail loudly at import rather than 404 in production. It checks the copy-free
 * slug list rather than the corpus, which keeps the check brand-independent
 * (`__tests__/unstoppable-product-slugs.test.ts` pins that list against both
 * the route directories and the page definitions).
 */
export function createUnstoppableProductRoute(
  slug: string,
): UnstoppableProductRoute {
  if (!FLAT_PRODUCT_SLUGS.includes(slug)) {
    throw new Error(`Unknown Unstoppable product page: ${slug}`);
  }

  return {
    generateMetadata: async function generateMetadata(): Promise<Metadata> {
      const brand = await requireMarketingBrandForCurrentRequest();
      const page = findProductPage(brand.id, slug);
      if (!page) return {};
      return buildBrandMetadata({
        brand,
        origin: new URL(siteCanonicalOrigin()),
        absoluteTitle: true,
        title: page.seoTitle || page.title,
        description: page.seoDescription || page.subtitle,
        canonicalPath: `/products/${encodeURIComponent(page.slug)}`,
      });
    },
    Page: async function ProductPage(): Promise<JSX.Element> {
      const currentHeaders = await headers();
      // Same viewer-scoped chrome resolution as every other marketing route;
      // see `lib/marketing-chrome-flags.ts`.
      const brand = await requireMarketingBrandForCurrentRequest();
      const page = findProductPage(brand.id, slug);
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
            entities={[
              buildFaqPageJsonLd(productPageFaqs(page, brand.web.title)),
            ]}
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
    },
  };
}
