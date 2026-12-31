import type { JSX } from 'react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { resolveMarketingViewerSession } from '@/lib/marketing-chrome-flags';
import { HomeLanding } from '@/components/home-landing';
import { MarketingLandingJsonLd } from '@/components/seo/json-ld';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { isMarketingSiteEnabled } from '@/lib/marketing-site';
import { getBrandForCurrentRequest } from '@/lib/brand';
import {
  getRawRequestHostFromHeaders,
  getRequestOrigin,
} from '@/lib/request-origin';
import { buildBrandMetadata } from '@/lib/metadata';
import {
  homeFaqItems,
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
  });
  return {
    ...metadata,
    title: { absolute: homepageTitleForBrand(brand) },
  };
}

function homeStructuredData(
  brand: WebBrandRuntime,
  heroDownload: MarketingDownloadConfig,
): JSX.Element {
  return (
    <MarketingLandingJsonLd
      brand={brand}
      download={heroDownload}
      faq={
        hasMarketingSurface(brand) ? homeFaqItems(brand.web.title) : undefined
      }
    />
  );
}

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

  if (!isMarketingSiteEnabled()) {
    redirect(session && session.user.isAnonymous !== true ? '/chat' : '/login');
  }

  if (session?.user.status === 'PENDING' && session.user.isAnonymous !== true) {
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

  const signedIn =
    session != null &&
    session.user.isAnonymous !== true &&
    session.user.status === 'ACTIVE';

  return (
    <HomeLanding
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
