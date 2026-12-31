import { Surface } from '@canopy/ui-shared/primitives/Surface';
import type { JSX } from 'react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { unstable_rethrow } from 'next/navigation';
import { loggerFor } from '@/lib/logger';
import { SiteHeader } from '@/components/site-header';
import { SiteFooter } from '@/components/site-footer';
import { GlyphBackdrop } from '@/components/glyph-field';
import { DownloadPanel } from '@/components/download-panel';
import { MobileAppsSection } from '@/components/mobile-apps-section';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import { UnstoppableDownloadPage } from '@/components/unstoppable-download-page';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { resolveMarketingViewerSession } from '@/lib/marketing-chrome-flags';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { getRequestOrigin } from '@/lib/request-origin';
import { buildBrandMetadata } from '@/lib/metadata';
import { isAutoActivateSignupsEnabled } from '@/lib/feature-flags/auto-activate-signups';
import {
  detectVisitorPlatform,
  isMobileVisitorPlatform,
  type VisitorPlatform,
} from '@/lib/visitor-platform';
import { RouteJsonLd } from '@/components/seo/json-ld';
import { buildSoftwareApplicationJsonLd } from '@/lib/seo/structured-data';
import {
  resolveMarketingDownloadConfig,
  type MarketingDownloadConfig,
} from '@/lib/marketing-download-config';
import { resolveHomebrewInstall } from '@/lib/homebrew-install-guide';
import { resolveUbuntuOneCommandInstall } from '@/lib/ubuntu-install-guide';
import { resolveDownloadStoreCodes } from '@/lib/mobile/store-qr-codes';
import {
  hasMarketingSurface,
  sourceRepositoryFor,
} from '@/lib/marketing-surface';

const log = loggerFor('download-page');

export async function generateMetadata(): Promise<Metadata> {
  const [brand, origin] = await Promise.all([
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  return buildBrandMetadata({
    brand,
    origin,
    title: 'Download',
    canonicalPath: '/download',
  });
}

const DOWNLOAD_SUBHEAD_WITH_MOBILE =
  'Install the desktop app and run your agents locally, with remote control from your phone or any browser.';
const DOWNLOAD_SUBHEAD_DESKTOP_ONLY =
  'Install the desktop app and run your agents locally, with remote control from any browser.';

function DownloadHero({
  brand,
  visitorPlatform,
  marketing = false,
  download,
}: {
  brand: WebBrandRuntime;
  download?: MarketingDownloadConfig;
  visitorPlatform: VisitorPlatform;
  marketing?: boolean;
}): JSX.Element {
  const productName = brand.web.title || brand.displayName;
  const mobileFirst = isMobileVisitorPlatform(visitorPlatform);
  if (marketing) {
    const repository = sourceRepositoryFor(brand);
    const releasesUrl =
      repository === null ? null : `${repository.url}/releases`;
    return (
      <UnstoppableDownloadPage
        storeCodes={resolveDownloadStoreCodes(brand)}
        productName={productName}
        visitorPlatform={visitorPlatform}
        initialDownloads={download?.initialDownloads}
        homebrewInstall={resolveHomebrewInstall(brand)}
        ubuntuInstall={resolveUbuntuOneCommandInstall(brand)}
        releasesUrl={releasesUrl}
      />
    );
  }

  const mobileSection = brand.web.mobileApps ? (
    <MobileAppsSection
      brandDisplayName={productName}
      mobileApps={brand.web.mobileApps}
    />
  ) : null;
  return (
    <section className="relative mx-auto flex w-full max-w-3xl flex-col items-center gap-8 px-4 py-16 text-center sm:px-6 lg:px-8">
      <div className="flex flex-col items-center gap-3">
        <h1 className="text-3xl font-semibold sm:text-4xl">
          {`Get started with ${productName}`}
        </h1>
        <p className="max-w-md fg-secondary">
          {mobileSection
            ? DOWNLOAD_SUBHEAD_WITH_MOBILE
            : DOWNLOAD_SUBHEAD_DESKTOP_ONLY}
        </p>
      </div>
      {mobileFirst && mobileSection}
      <DownloadPanel brandDisplayName={productName} />
      {!mobileFirst && mobileSection}
    </section>
  );
}

export default async function DownloadPage(): Promise<JSX.Element> {
  const currentHeaders = await headers();
  const visitorPlatform = detectVisitorPlatform(
    currentHeaders.get('user-agent') ?? '',
  );
  const session = await resolveMarketingViewerSession(currentHeaders);

  const [brand, autoActivateSignups] = await Promise.all([
    getBrandForCurrentRequest(),
    isAutoActivateSignupsEnabled(),
  ]);
  const pendingSession = session?.user.status === 'PENDING';
  const signedIn =
    session != null &&
    session.user.isAnonymous !== true &&
    session.user.status === 'ACTIVE';
  if (hasMarketingSurface(brand)) {
    const download = await resolveMarketingDownloadConfig(
      brand.web.title || brand.displayName,
      brand,
    ).catch((error: unknown): undefined => {
      unstable_rethrow(error);
      log.error('Download page release resolution failed', { error });
      return undefined;
    });
    return (
      <UnstoppableMarketingShell
        autoActivateSignups={autoActivateSignups}
        pendingSession={pendingSession}
        signedIn={signedIn}
        surface="depth"
      >
        <RouteJsonLd
          entities={[
            buildSoftwareApplicationJsonLd({
              brand,
              downloads:
                download?.initialDownloads?.stream === 'stable'
                  ? download.initialDownloads
                  : null,
              downloadPath: '/download',
            }),
          ]}
        />
        <DownloadHero
          brand={brand}
          visitorPlatform={visitorPlatform}
          download={download}
          marketing
        />
      </UnstoppableMarketingShell>
    );
  }
  return (
    <Surface variant="page">
      <SiteHeader
        brand={brand}
        pendingSession={pendingSession}
        signedIn={signedIn}
      />
      <main className="relative flex-1">
        <GlyphBackdrop glow />
        <DownloadHero brand={brand} visitorPlatform={visitorPlatform} />
      </main>
      <SiteFooter />
    </Surface>
  );
}
