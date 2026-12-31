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
