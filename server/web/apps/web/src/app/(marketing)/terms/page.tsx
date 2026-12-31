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

export default async function TermsPage(): Promise<JSX.Element> {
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
        surface="depth"
      >
        {structuredData}
        <TermsContent
          contactEmail={brand.web.legalEmail ?? null}
          layout="landing"
        />
      </UnstoppableMarketingShell>
    );
  }
  return (
    <Surface variant="page">
      <SiteHeader brand={brand} pendingSession={pendingSession} />
      <main className="flex-1">
        {structuredData}
        <TermsContent contactEmail={brand.web.legalEmail ?? null} />
      </main>
      <SiteFooter />
    </Surface>
  );
}
