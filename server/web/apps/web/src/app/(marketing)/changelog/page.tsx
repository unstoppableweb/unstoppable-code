import { Surface } from '@canopy/ui-shared/primitives/Surface';
import type { JSX } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { headers } from 'next/headers';
import { parseReleaseNotesFeed } from '@canopy/protocol/release-notes';
import {
  ChangelogPage,
  changelogDescription,
  changelogTitle,
} from '@/components/changelog/changelog-page';
import { GlyphBackdrop } from '@/components/glyph-field';
import { SiteFooter } from '@/components/site-footer';
import { SiteHeader } from '@/components/site-header';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { buildBrandMetadata } from '@/lib/metadata';
import { CHANGELOG_URL } from '@/lib/marketing-links';
import { getRequestOrigin } from '@/lib/request-origin';
import { releaseNotesResponse } from '@/lib/release-notes/read';
import {
  parseReleaseNotesQuery,
  type ReleaseNotesQuery,
} from '@/lib/release-notes/query';
import { getChangelogEntries } from './release-notes';

export async function generateMetadata(): Promise<Metadata> {
  const [brand, origin] = await Promise.all([
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  const canonical = new URL(CHANGELOG_URL, origin).href;
  return {
    ...buildBrandMetadata({
      brand,
      description: changelogDescription(brand.displayName),
      origin,
      title: changelogTitle(brand.displayName),
      url: canonical,
    }),
    alternates: { canonical },
  };
}

/**
 * `/changelog` — rollout-gated release notes for published releases.
 *
 * Served for every brand, like `/download`: the desktop "What's new" dialog
 * links here on whichever cloud origin its build is configured with, and the
 * default `canopy` brand (localhost, staging) declares no marketing surface.
 * A brand with the marketing chrome gets the marketing shell; any other brand
 * gets the neutral shell once its viewer passes the release-notes flag.
 */
export default async function ChangelogRoute({
  searchParams,
}: {
  searchParams?: Promise<{
    version?: string | string[];
    before?: string | string[];
  }>;
} = {}): Promise<JSX.Element> {
  const search = await searchParams;
  let query: ReleaseNotesQuery;
  try {
    query = parseReleaseNotesQuery({
      version: search?.version,
      before: search?.before,
    });
  } catch {
    notFound();
  }
  const url = new URL('https://release-notes.invalid/api/v1/release-notes');
  if (query.version) url.searchParams.set('version', query.version);
  if (query.before) url.searchParams.set('before', query.before);
  const response = await releaseNotesResponse(
    new Request(url, { headers: await headers() }),
  );
  if (response.status === 404) notFound();
  const feed = response.ok
    ? parseReleaseNotesFeed(await response.text())
    : null;
  const [brand, chrome] = await Promise.all([
    getBrandForCurrentRequest(),
    resolveMarketingChromeFlags(),
  ]);
  const entries = await getChangelogEntries(
    brand.displayName,
    feed?.entries ?? [],
  );
  const history = {
    nextBefore: feed?.nextBefore,
    showAllReleases: Boolean(query.version || query.before),
  };
  if (hasMarketingSurface(brand)) {
    return (
      <UnstoppableMarketingShell
        autoActivateSignups={chrome.autoActivateSignups}
        pendingSession={chrome.pendingSession}
        signedIn={chrome.signedIn}
        surface="depth"
      >
        <ChangelogPage
          appName={brand.displayName}
          entries={entries}
          {...history}
        />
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
      {/* The backdrop is `absolute inset-0`, so `main` is its positioned
          parent and the article sits above it. */}
      <main className="relative flex-1">
        <GlyphBackdrop />
        <div className="relative">
          <ChangelogPage
            appName={brand.displayName}
            entries={entries}
            chrome="plain"
            {...history}
          />
        </div>
      </main>
      <SiteFooter />
    </Surface>
  );
}
