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
