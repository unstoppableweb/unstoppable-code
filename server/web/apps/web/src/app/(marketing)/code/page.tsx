import { headers } from 'next/headers';
import { buildBrandMetadata } from '@/lib/metadata';
import { siteCanonicalOrigin } from '@/lib/seo/site-origin';
import type { JSX } from 'react';
import type { Metadata } from 'next';
import { UnstoppableCodeLanding } from '@/components/unstoppable-code-landing';
import { MarketingLandingJsonLd } from '@/components/seo/json-ld';
import { faqItems } from '@/components/unstoppable-comparison-data';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { resolveMarketingDownloadConfig } from '@/lib/marketing-download-config';
import { sourceRepositoryFor } from '@/lib/marketing-surface';
import { requireMarketingBrandForCurrentRequest } from '@/lib/unstoppable-marketing-brand';
import {
  homepageKeywordsForBrand,
  homepageTitleForBrand,
} from '@/lib/landing-copy';

/**
 * METADATA IS PER-REQUEST, NOT MODULE-SCOPE.
 *
 * This used to be a static `metadata` object whose `<title>` hard-coded one
 * brand's product name while the body resolved the request brand. `apps/web`
 * serves several branded hostnames from one deployment, so a second brand
 * shipping its own corpus would have served its own body copy under
 * Unstoppable's `<title>`. Same cross-brand `<head>` leak already fixed for the
 * 24 flat product routes in `components/unstoppable-product-route.tsx`.
 */
export async function generateMetadata(): Promise<Metadata> {
  const brand = await requireMarketingBrandForCurrentRequest();
  return buildBrandMetadata({
    brand,
    origin: new URL(siteCanonicalOrigin()),
    canonicalPath: '/code',
    absoluteTitle: true,
    title: homepageTitleForBrand(brand),
    description:
      'Run Claude Code, Codex, and CLI agents in an agent IDE with isolated worktrees, built-in browser testing, and shared team context.',
    keywords: homepageKeywordsForBrand(brand),
  });
}

export default async function CodePage(): Promise<JSX.Element> {
  const currentHeaders = await headers();
  // Every input the public chrome needs is viewer-dependent, so none of it may
  // fall back to a component default: `autoActivateSignups` decides whether the
  // primary CTA is "Try it free" or the invite-only "Request access", and
  // `pendingSession` flips it to "Request status" for a viewer still awaiting
  // approval — which is what `app/page.tsx` already does for the same viewer.
  // `resolveMarketingChromeFlags` is the single shared resolver for all of it;
  // see its note for why these routes read the session at all.
  const brand = await requireMarketingBrandForCurrentRequest();
  const [chrome, heroDownload] = await Promise.all([
    resolveMarketingChromeFlags(),
    resolveMarketingDownloadConfig(brand.displayName, brand, {
      userAgent: currentHeaders.get('user-agent'),
    }),
  ]);
  return (
    <>
      <MarketingLandingJsonLd
        brand={brand}
        download={heroDownload}
        faq={faqItems(brand.web.title)}
      />
      <UnstoppableCodeLanding
        nonce={currentHeaders.get('x-nonce') ?? undefined}
        productName={brand.web.title}
        defaultColorMode={brand.theme.defaultColorMode}
        autoActivateSignups={chrome.autoActivateSignups}
        heroDownload={heroDownload}
        pendingSession={chrome.pendingSession}
        signedIn={chrome.signedIn}
        mobileApps={brand.web.mobileApps}
        sourceRepository={sourceRepositoryFor(brand)}
        variant="code"
      />
    </>
  );
}
