import { Surface } from '@canopy/ui-shared/primitives/Surface';
import type { JSX } from 'react';
import type { Metadata } from 'next';
import { SiteHeader } from '@/components/site-header';
import { SiteFooter } from '@/components/site-footer';
import { PrivacyContent } from '@/components/legal/privacy-content';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { getRequestOrigin } from '@/lib/request-origin';
import { buildBrandMetadata } from '@/lib/metadata';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { RouteJsonLd } from '@/components/seo/json-ld';
import { buildWebPageJsonLd } from '@/lib/seo/structured-data';
import { CookiePreferencesButton } from '@/components/cookie-preferences-button';
import { COOKIE_PREFERENCES_FRAGMENT } from '@/lib/cookie-consent/config';

function CookiePreferencesControl(): JSX.Element {
  return (
    <div
      id={COOKIE_PREFERENCES_FRAGMENT}
      data-testid="privacy-cookie-preferences"
      className="pt-1 flex scroll-mt-24 flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between"
    >
      <p className="max-w-xl text-s leading-relaxed fg-secondary">
        Choose which optional tracking to allow. Essential features, performance
        monitoring, and first-party attribution stay on.
      </p>
      <CookiePreferencesButton className="shrink-0" />
    </div>
  );
}

export async function generateMetadata(): Promise<Metadata> {
  const [brand, origin] = await Promise.all([
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  return buildBrandMetadata({
    brand,
    origin,
    title: 'Privacy Policy',
    canonicalPath: '/privacy',
  });
}

export default async function PrivacyPage(): Promise<JSX.Element> {
  const [brand, { autoActivateSignups, pendingSession }] = await Promise.all([
    getBrandForCurrentRequest(),
    resolveMarketingChromeFlags(),
  ]);
  const structuredData = (
    <RouteJsonLd
      entities={[
        buildWebPageJsonLd({
          canonicalPath: '/privacy',
          name: 'Privacy Policy',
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
        <PrivacyContent
          brandDisplayName={brand.displayName}
          contactEmail={brand.web.privacyEmail ?? null}
          cookiesAction={<CookiePreferencesControl />}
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
        <PrivacyContent
          brandDisplayName={brand.displayName}
          contactEmail={brand.web.privacyEmail ?? null}
          cookiesAction={<CookiePreferencesControl />}
        />
      </main>
      <SiteFooter />
    </Surface>
  );
}
