import { Surface } from '@canopy/ui-shared/primitives/Surface';
import type { JSX } from 'react';
import type { Metadata } from 'next';
import { SiteHeader } from '@/components/site-header';
import { SiteFooter } from '@/components/site-footer';
import { TermsContent } from '@/components/legal/terms-content';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { getRequestOrigin } from '@/lib/request-origin';
import { buildBrandMetadata } from '@/lib/metadata';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { RouteJsonLd } from '@/components/seo/json-ld';
import { buildWebPageJsonLd } from '@/lib/seo/structured-data';

export async function generateMetadata(): Promise<Metadata> {
  const [brand, origin] = await Promise.all([
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  return buildBrandMetadata({
    brand,
    origin,
    title: 'Terms of Service',
    canonicalPath: '/terms',
  });
}

/**
 * Public Terms of Service page. Shares the landing chrome (SiteHeader /
 * SiteFooter) and renders the Terms of Service content.
 */
export default async function TermsPage(): Promise<JSX.Element> {
  // This page is public but is NOT only reached by anonymous visitors, and the
  // marketing chrome it renders is viewer-dependent (the primary CTA, the
  // sign-in destination). Resolving those through the shared helper keeps ONE
  // resolver for the public chrome: a PENDING viewer is not offered a trial here while `app/page.tsx` tells them
  // "Request status" in the same session.
  const [brand, { autoActivateSignups, pendingSession }] = await Promise.all([
    getBrandForCurrentRequest(),
    resolveMarketingChromeFlags(),
  ]);
  const structuredData = (
    <RouteJsonLd
      entities={[
        buildWebPageJsonLd({
          canonicalPath: '/terms',
          name: 'Terms of Service',
        }),
      ]}
    />
  );
  if (hasMarketingSurface(brand)) {
    return (
      <UnstoppableMarketingShell
        autoActivateSignups={autoActivateSignups}
        pendingSession={pendingSession}
      >
        {structuredData}
        <div className={marketingStyles.legalContent}>
          <TermsContent contactEmail={brand.web.legalEmail ?? null} />
        </div>
      </UnstoppableMarketingShell>
    );
  }
  return (
    <Surface variant="page">
      {/*
        `pendingSession` is threaded here too, not just into the marketing
        shell above. `SiteHeader` defaults it to `false`, so omitting it gave a
        PENDING viewer on a non-marketing brand "Sign in" -> `/login` while
        `/` gave the same viewer "Request status" -> `/pending` in the same
        session.
      */}
      <SiteHeader brand={brand} pendingSession={pendingSession} />
      <main className="flex-1">
        {structuredData}
        <TermsContent contactEmail={brand.web.legalEmail ?? null} />
      </main>
      <SiteFooter />
    </Surface>
  );
}
