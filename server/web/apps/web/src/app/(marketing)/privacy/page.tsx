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
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { RouteJsonLd } from '@/components/seo/json-ld';
import { buildWebPageJsonLd } from '@/lib/seo/structured-data';
import { CookiePreferencesButton } from '@/components/cookie-preferences-button';
import { COOKIE_PREFERENCES_FRAGMENT } from '@/lib/cookie-consent/config';

/**
 * The stable destination for every "change your choices" link, including the
 * standalone unsubscribe document that never renders the banner. The fragment
 * itself opens the dialog; this block is what it scrolls to, and what a
 * visitor arriving without the fragment can still find.
 */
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

/**
 * Public Privacy Policy page. Shares the landing chrome (SiteHeader /
 * SiteFooter) and renders the Privacy Policy content.
 */
export default async function PrivacyPage(): Promise<JSX.Element> {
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
      >
        {structuredData}
        <div className={marketingStyles.legalContent}>
          <PrivacyContent
            brandDisplayName={brand.displayName}
            contactEmail={brand.web.privacyEmail ?? null}
            cookiesAction={<CookiePreferencesControl />}
          />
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
