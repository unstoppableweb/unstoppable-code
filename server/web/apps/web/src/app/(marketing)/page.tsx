import type { JSX } from 'react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { resolveMarketingViewerSession } from '@/lib/marketing-chrome-flags';
import { HomeLanding } from '@/components/home-landing';
import { MarketingLandingJsonLd } from '@/components/seo/json-ld';
import { faqItems } from '@/components/unstoppable-comparison-data';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { isMarketingSiteEnabled } from '@/lib/marketing-site';
import { getBrandForCurrentRequest } from '@/lib/brand';
import {
  getRawRequestHostFromHeaders,
  getRequestOrigin,
} from '@/lib/request-origin';
import { buildBrandMetadata } from '@/lib/metadata';
import { socialImageForBrand } from '@/lib/social-image';
import {
  homepageKeywordsForBrand,
  homepageShareDescriptionForBrand,
  homepageTitleForBrand,
  SOCIAL_IMAGE_HEADLINE,
} from '@/lib/landing-copy';
import { isAutoActivateSignupsEnabled } from '@/lib/feature-flags/auto-activate-signups';
import { isSsoRedirectEnabledForAnonymous } from '@/lib/feature-flags/sso-redirect';
import {
  resolveMarketingDownloadConfig,
  type MarketingDownloadConfig,
} from '@/lib/marketing-download-config';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { resolveWebSignInUiConfig } from '@/lib/web-signin/config';
import { isAutomaticSsoEntry } from '@/lib/web-signin/entry-policy';

/**
 * Canonical brand metadata for the most-shared public route. Social previews
 * use the hero headline. Copy is unconditional across free-access/billing settings;
 * metadata generation must not evaluate page-body feature flags.
 */
export async function generateMetadata(): Promise<Metadata> {
  const [brand, origin] = await Promise.all([
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  const metadata = buildBrandMetadata({
    brand,
    origin,
    title: SOCIAL_IMAGE_HEADLINE,
    canonicalPath: '/',
    description: homepageShareDescriptionForBrand(brand),
    keywords: homepageKeywordsForBrand(brand),
    // Set here too: the page's OpenGraph replaces the layout's.
    images: [socialImageForBrand(brand)],
  });
  // The root layout's title template only composes child segments, and `/`
  // shares the layout's segment, so the document title is set in full here.
  return {
    ...metadata,
    title: { absolute: homepageTitleForBrand(brand) },
  };
}

/** The FAQ is part of the graph only where the marketing landing shows it. */
function homeStructuredData(
  brand: WebBrandRuntime,
  heroDownload: MarketingDownloadConfig,
): JSX.Element {
  return (
    <MarketingLandingJsonLd
      brand={brand}
      download={heroDownload}
      faq={hasMarketingSurface(brand) ? faqItems(brand.web.title) : undefined}
    />
  );
}

/**
 * Public root route. It lives outside the `(protected)` group so every viewer
 * can render the brand-aware landing. A pending account keeps its request-state
 * CTA, but ACTIVE and INACTIVE accounts see the same public page body.
 */
export default async function HomePage(): Promise<JSX.Element> {
  const currentHeaders = await headers();
  const signInUiConfig = resolveWebSignInUiConfig();
  if (
    isAutomaticSsoEntry({
      requestHost: getRawRequestHostFromHeaders({ headers: currentHeaders }),
      mode: signInUiConfig.mode,
    }) &&
    (await isSsoRedirectEnabledForAnonymous())
  ) {
    redirect('/login?callbackURL=%2Fchat');
  }

  const session = await resolveMarketingViewerSession(currentHeaders);

  // `CANOPY_WEB_MARKETING_SITE=off` (CAN-7958): no landing, whatever the
  // brand. A temporary redirect, because the switch is reversible and a
  // cached permanent one would outlive it. The `(protected)` layout routes
  // PENDING and INACTIVE accounts on from `/chat`.
  if (!isMarketingSiteEnabled()) {
    redirect(session && session.user.isAnonymous !== true ? '/chat' : '/login');
  }

  if (session?.user.status === 'PENDING' && session.user.isAnonymous !== true) {
    // Pending users keep access to the public landing — the (protected)
    // layout already routes them to /pending everywhere else, and bouncing
    // them off `/` too would trap them on the confirmation page. The landing
    // header flips its CTAs to request status, while the public hero keeps its
    // download action. Resolve the same stream and Windows gate as the
    // anonymous branch so that action stays truthful for pending users too.
    const brandPromise = getBrandForCurrentRequest();
    const [brand, heroDownload] = await Promise.all([
      brandPromise,
      brandPromise.then((resolved) =>
        resolveMarketingDownloadConfig(resolved.displayName, resolved, {
          userAgent: currentHeaders.get('user-agent'),
        }),
      ),
    ]);
    return (
      <HomeLanding
        nonce={currentHeaders.get('x-nonce') ?? undefined}
        brand={brand}
        pendingSession
        releaseStream={heroDownload.stream}
        internalReleasesUrl={heroDownload.internalReleasesUrl}
        windowsDownloadAvailable={heroDownload.windowsDownloadAvailable}
        platformDownloads={heroDownload.platformDownloads}
        initialHeroDestination={heroDownload.initialHeroDestination}
        structuredData={homeStructuredData(brand, heroDownload)}
      />
    );
  }

  // The release resolves on the server (shared five-minute cache) so every
  // hero download link works in the initial HTML.
  const brandPromise = getBrandForCurrentRequest();
  const [brand, autoActivateSignups, heroDownload] = await Promise.all([
    brandPromise,
    isAutoActivateSignupsEnabled(),
    brandPromise.then((resolved) =>
      resolveMarketingDownloadConfig(resolved.displayName, resolved, {
        userAgent: currentHeaders.get('user-agent'),
      }),
    ),
  ]);

  // Chrome only. The body is identical for every viewer; this just keeps the
  // header from offering "Sign in" to someone who already is, and points them
  // at `/chat` instead. A guest (REG-2784) is treated as signed out — it has
  // no app to open.
  const signedIn =
    session != null &&
    session.user.isAnonymous !== true &&
    session.user.status === 'ACTIVE';

  return (
    <HomeLanding
      nonce={currentHeaders.get('x-nonce') ?? undefined}
      brand={brand}
      signedIn={signedIn}
      autoActivateSignups={autoActivateSignups}
      releaseStream={heroDownload.stream}
      internalReleasesUrl={heroDownload.internalReleasesUrl}
      windowsDownloadAvailable={heroDownload.windowsDownloadAvailable}
      platformDownloads={heroDownload.platformDownloads}
      initialHeroDestination={heroDownload.initialHeroDestination}
      structuredData={homeStructuredData(brand, heroDownload)}
    />
  );
}
