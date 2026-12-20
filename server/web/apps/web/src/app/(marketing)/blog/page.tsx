import type { JSX } from 'react';
import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import {
  BLOG_INDEX_DESCRIPTION,
  BLOG_INDEX_TITLE,
  BlogIndex,
} from '@/components/blog/blog-index';
import { BlogSearchResults } from '@/components/blog/blog-search-results';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import { paginateBlogPosts, publishedBlogPosts } from '@/lib/blog/blog-corpus';
import { blogPostKindInfo, parseBlogKindParam } from '@/lib/blog/blog-kinds';
import { buildBlogMetadata } from '@/lib/blog/blog-metadata';
import {
  blogSearchHref,
  parseBlogSearchPage,
  searchBlogPosts,
} from '@/lib/blog/blog-search';
import { normalizeContentSearchQuery } from '@/lib/markdown-content/content-search';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { getRequestOrigin } from '@/lib/request-origin';
import { requireMarketingBrandForCurrentRequest } from '@/lib/unstoppable-marketing-brand';

type BlogSearchParams = Record<string, string | string[] | undefined>;

interface BlogIndexPageProps {
  searchParams: Promise<BlogSearchParams>;
}

export async function generateMetadata({
  searchParams,
}: BlogIndexPageProps): Promise<Metadata> {
  const [{ q, type }, brand, origin] = await Promise.all([
    searchParams,
    requireMarketingBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  const query = normalizeContentSearchQuery(q);
  const kind = parseBlogKindParam(type);
  const isSearch = query !== '' || kind !== undefined;
  return buildBlogMetadata({
    brand,
    description: BLOG_INDEX_DESCRIPTION,
    // Search and filter pages are unbounded permutations of the index; keep
    // them out of the index but let crawlers follow the results.
    index: !isSearch,
    origin,
    path: '/blog',
    title: searchPageTitle(query, kind),
  });
}

/** Longest query echoed into a page title, so tabs and shared links stay readable. */
const TITLE_QUERY_MAX_LENGTH = 60;

/** A search or filter page names what it shows, so tabs and history differ. */
function searchPageTitle(
  query: string,
  kind: ReturnType<typeof parseBlogKindParam>,
): string {
  if (query !== '') {
    const shown =
      query.length > TITLE_QUERY_MAX_LENGTH
        ? `${query.slice(0, TITLE_QUERY_MAX_LENGTH).trimEnd()}…`
        : query;
    return `Search: ${shown} · ${BLOG_INDEX_TITLE}`;
  }
  if (kind !== undefined) {
    return `${blogPostKindInfo(kind).label} · ${BLOG_INDEX_TITLE}`;
  }
  return BLOG_INDEX_TITLE;
}

/**
 * `/blog` — the lander, or search results when `?q=` or `?type=` is set.
 *
 * Search is a plain GET form rendered here on the server, so it works without
 * client JavaScript and every result page is a shareable URL.
 *
 * No `generateStaticParams` / static export anywhere in this section: the brand
 * gate reads `headers()`, which forces dynamic rendering regardless.
 */
export default async function BlogIndexPage({
  searchParams,
}: BlogIndexPageProps): Promise<JSX.Element> {
  const [{ page, q, type }, , { autoActivateSignups, pendingSession }] =
    await Promise.all([
      searchParams,
      requireMarketingBrandForCurrentRequest(),
      resolveMarketingChromeFlags(),
    ]);
  const posts = publishedBlogPosts();
  const postPage = paginateBlogPosts(posts, 1);
  if (postPage === undefined) notFound();
  const query = normalizeContentSearchQuery(q);
  const kind = parseBlogKindParam(type);
  const isSearch = query !== '' || kind !== undefined;
  const searchPage = isSearch
    ? searchBlogPosts({ kind, page: parseBlogSearchPage(page), posts, query })
    : undefined;
  if (searchPage?.pageOutOfRange === true) {
    redirect(
      blogSearchHref({
        kindParam:
          kind === undefined ? undefined : blogPostKindInfo(kind).param,
        page: searchPage.page,
        query,
      }),
    );
  }
  return (
    <UnstoppableMarketingShell
      autoActivateSignups={autoActivateSignups}
      pendingSession={pendingSession}
    >
      {searchPage !== undefined ? (
        <BlogSearchResults kind={kind} query={query} searchPage={searchPage} />
      ) : (
        <BlogIndex allPosts={posts} postPage={postPage} />
      )}
    </UnstoppableMarketingShell>
  );
}
