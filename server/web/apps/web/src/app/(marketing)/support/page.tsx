import type { JSX } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import {
  SUPPORT_INDEX_DESCRIPTION,
  SUPPORT_INDEX_TITLE,
  SupportHome,
} from '@/components/support/support-home';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { getRequestOrigin } from '@/lib/request-origin';
import {
  publishedSupportArticles,
  searchSupportArticles,
} from '@/lib/support/support-corpus';
import { buildSupportMetadata } from '@/lib/support/support-metadata';
import { supportContactEmail } from '@/lib/support/support-origin';
import { SUPPORT_INDEX_PATH } from '@/lib/support/support-paths';
import {
  supportCategoryTiles,
  supportStartHereArticles,
} from '@/lib/support/support-presentation';
import { normalizeContentSearchQuery } from '@/lib/markdown-content/content-search';
import { requireMarketingBrandForCurrentRequest } from '@/lib/unstoppable-marketing-brand';

type SupportSearchParams = Record<string, string | string[] | undefined>;

interface SupportIndexProps {
  searchParams: Promise<SupportSearchParams>;
}

export async function generateMetadata({
  searchParams,
}: SupportIndexProps): Promise<Metadata> {
  const [{ q }, brand, origin] = await Promise.all([
    searchParams,
    requireMarketingBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  const hasArticles = publishedSupportArticles().length > 0;
  const isSearch = normalizeContentSearchQuery(q) !== '';
  return buildSupportMetadata({
    brand,
    description: SUPPORT_INDEX_DESCRIPTION,
    // Search result pages are unbounded query permutations of the landing
    // page; keep them out of the index but let crawlers follow the results.
    index: hasArticles && !isSearch,
    origin,
    path: SUPPORT_INDEX_PATH,
    title: SUPPORT_INDEX_TITLE,
  });
}

/**
 * `/support` — help-center landing page with search and category browsing.
 *
 * 404s until at least one support article is published, matching the sitemap,
 * which omits `/support` for an empty silo.
 */
export default async function SupportIndexPage({
  searchParams,
}: SupportIndexProps): Promise<JSX.Element> {
  const [{ q }, brand, { autoActivateSignups, pendingSession }] =
    await Promise.all([
      searchParams,
      requireMarketingBrandForCurrentRequest(),
      resolveMarketingChromeFlags(),
    ]);
  const categories = supportCategoryTiles();
  if (categories.length === 0) notFound();
  const query = normalizeContentSearchQuery(q);
  return (
    <UnstoppableMarketingShell
      autoActivateSignups={autoActivateSignups}
      pendingSession={pendingSession}
    >
      <SupportHome
        categories={categories}
        contactEmail={supportContactEmail(brand)}
        query={query}
        results={query === '' ? [] : searchSupportArticles(query)}
        startHere={supportStartHereArticles()}
      />
    </UnstoppableMarketingShell>
  );
}
