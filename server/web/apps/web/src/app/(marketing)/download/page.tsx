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

/**
 * Hero subhead, in two forms.
 *
 * The mobile apps section on this page is brand-gated, so the subhead has to
 * be too. A brand that declares no store listings renders no badges, and a
 * static line naming the phone would promise a download the page does not
 * offer — worse than saying nothing, because the visitor would go looking for
 * it. The default `canopy` brand is exactly that case.
 *
 * Phone is named before browser in the declaring form: on this page the store
 * badges are ordered first for a mobile visitor, so the copy matches what they
 * actually see beneath it.
 */
const DOWNLOAD_SUBHEAD_WITH_MOBILE =
  'Install the desktop app and run your agents locally, with remote control from your phone or any browser.';
const DOWNLOAD_SUBHEAD_DESKTOP_ONLY =
  'Install the desktop app and run your agents locally, with remote control from any browser.';

/**
 * Shared download hero + panels for the public landing surface. The mobile
 * apps section is brand-gated: it renders only when the brand pack declares
 * store listings.
 */
function DownloadHero({
  brand,
  visitorPlatform,
  marketing = false,
  download,
}: {
  brand: WebBrandRuntime;
  /** Server-resolved release for the marketing list's initial HTML links. */
  download?: MarketingDownloadConfig;
  /** Detected from the `user-agent` header; orders the platform rows. */
  visitorPlatform: VisitorPlatform;
  /** Render the app.unstoppable.ai homepage-derived marketing treatment. */
  marketing?: boolean;
}): JSX.Element {
  const productName = brand.web.title || brand.displayName;
  // Store badges above the desktop panel for phone visitors. Resolved from
  // the user agent rather than a CSS `order-*` utility: `order-*` keys off
  // viewport width, so a narrow desktop window would wrongly get mobile-first
  // ordering.
  const mobileFirst = isMobileVisitorPlatform(visitorPlatform);
  const mobileSection = brand.web.mobileApps ? (
    <MobileAppsSection
      brandDisplayName={productName}
      mobileApps={brand.web.mobileApps}
      heading={marketing ? 'Mobile app' : undefined}
      description={
        marketing
          ? 'Remote control your desktop agents from iOS or Android.'
          : undefined
      }
    />
  ) : null;

  if (marketing) {
    const repository = sourceRepositoryFor(brand);
    const releasesUrl =
      repository === null ? null : `${repository.url}/releases`;
    // Brand-runtime name, never a literal. `hasMarketingSurface()` is the
    // CHROME capability and explicitly does NOT imply corpus ownership (see
    // `lib/marketing-surface.ts`), and unlike `/code`, `/work`, and
    // `/products/*` this route does not fail closed on it -- so any brand
    // declaring `web.marketing` reaches this page.
    return (
      <UnstoppableDownloadPage
        mobileApps={brand.web.mobileApps ?? null}
        productName={productName}
        visitorPlatform={visitorPlatform}
        initialDownloads={download?.initialDownloads}
        homebrewInstall={resolveHomebrewInstall(brand)}
        ubuntuInstall={resolveUbuntuOneCommandInstall(brand)}
        releasesUrl={releasesUrl}
      />
    );
  }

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

/**
 * Public desktop download page. The installer artifacts are already public and
 * the resolver route (`/api/download`) is unauthenticated, so this SEO-friendly
 * surface is always reachable. The proxy intentionally keeps `/download`
 * public. Every viewer receives the public marketing shell; session state only
 * changes pending-account chrome and viewer-targeted billing links. No
 * redirects are added.
 */
export default async function DownloadPage(): Promise<JSX.Element> {
  const currentHeaders = await headers();
  // This route already awaits `headers()` and `getSession`, so it is fully
  // dynamic with no CDN cache in front of it: reading the UA adds no boundary
  // and no I/O.
  const visitorPlatform = detectVisitorPlatform(
    currentHeaders.get('user-agent') ?? '',
  );
  // Match the (protected) layout / root-route freshness guarantee: act on
  // non-ACTIVE cached sessions only after a live re-read without the cookie
  // cache.
  const session = await resolveMarketingViewerSession(currentHeaders);

  // All viewers use the existing public surface.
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
    // Shared five-minute release cache; visitor ordering stays per request.
    // An unexpected failure keeps the page up with the client-side lookup.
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
      >
        {/* Operating systems only from the public release this page links. */}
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
      {/* Match the landing's public-surface treatment so the glyph theme is
          shared here too: the backdrop is `absolute inset-0`, so `main` is the
          positioned parent and the content column sits above it via `relative`. */}
      <main className="relative flex-1">
        <GlyphBackdrop glow />
        <DownloadHero brand={brand} visitorPlatform={visitorPlatform} />
      </main>
      <SiteFooter />
    </Surface>
  );
}
