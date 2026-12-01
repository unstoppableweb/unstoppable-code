import { Surface } from '@canopy/ui-shared/primitives/Surface';
import type { JSX } from 'react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { SiteHeader } from '@/components/site-header';
import { SiteFooter } from '@/components/site-footer';
import { GlyphBackdrop } from '@/components/glyph-field';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import { DownloadStartedPage } from '@/components/download-started-page';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { getRequestOrigin } from '@/lib/request-origin';
import { buildBrandMetadata } from '@/lib/metadata';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { DOWNLOAD_STARTED_PATH } from '@/lib/downloads/download-contract';
import {
  resolveDownloadStartRequest,
  type DownloadStartRequest,
} from '@/lib/downloads/download-start-request';
import { resolveDownloadCommunityLinks } from '@/lib/download-community-links';
import { resolveUbuntuInstallGuidePath } from '@/lib/ubuntu-install-guide';

export async function generateMetadata(): Promise<Metadata> {
  const [brand, origin] = await Promise.all([
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  return buildBrandMetadata({
    brand,
    origin,
    title: 'Download',
    canonicalPath: DOWNLOAD_STARTED_PATH,
    index: false,
  });
}

/**
 * Starts the tracked download once per new document. Rendered only for human,
 * non-prefetch requests; `resolveDownloadStartRequest` leaves both null
 * otherwise. The root layout owns the noscript fallback in the document head.
 * Hydration never re-executes this server-rendered inline script.
 */
function DownloadStartBootstrap({
  start,
}: {
  start: DownloadStartRequest;
}): JSX.Element | null {
  if (!start.autoStart || start.script === null) return null;
  return (
    <script
      nonce={start.nonce ?? undefined}
      suppressHydrationWarning
      dangerouslySetInnerHTML={{ __html: start.script }}
    />
  );
}

/**
 * Post-download confirmation for stable desktop installers (CAN-447). Every
 * installer control reaches it through full-document navigation. The request
 * reads headers and the session, so the route is dynamic and its
 * nonce-bearing, request-specific HTML never enters a shared cache. Release
 * availability and attribution stay with the tracker this page navigates to.
 */
export default async function DownloadStartedRoute({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<JSX.Element> {
  const [params, currentHeaders] = await Promise.all([searchParams, headers()]);
  const start = resolveDownloadStartRequest(params, currentHeaders);
  if (start === null) redirect('/download');

  const [brand, chrome] = await Promise.all([
    getBrandForCurrentRequest(),
    resolveMarketingChromeFlags(),
  ]);
  const content = (
    <>
      <DownloadStartBootstrap start={start} />
      <DownloadStartedPage
        platform={start.intent.platform}
        communityLinks={resolveDownloadCommunityLinks(brand.web.marketing)}
        ubuntuGuideHref={
          // Support pages 404 on brands without a marketing surface.
          hasMarketingSurface(brand) ? resolveUbuntuInstallGuidePath() : null
        }
      />
    </>
  );

  if (hasMarketingSurface(brand)) {
    return (
      <UnstoppableMarketingShell
        autoActivateSignups={chrome.autoActivateSignups}
        pendingSession={chrome.pendingSession}
        signedIn={chrome.signedIn}
      >
        {content}
      </UnstoppableMarketingShell>
    );
  }
  return (
    <Surface variant="page">
      <SiteHeader
        brand={brand}
        pendingSession={chrome.pendingSession}
        signedIn={chrome.signedIn}
      />
      <main className="relative flex-1">
        <GlyphBackdrop glow />
        <div className="relative">{content}</div>
      </main>
      <SiteFooter />
    </Surface>
  );
}
