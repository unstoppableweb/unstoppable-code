import type { JSX } from 'react';
import type { Metadata } from 'next';
import { notFound, permanentRedirect } from 'next/navigation';
import {
  BLOG_INDEX_DESCRIPTION,
  BlogIndex,
} from '@/components/blog/blog-index';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import { paginateBlogPosts, publishedBlogPosts } from '@/lib/blog/blog-corpus';
import { buildBlogMetadata } from '@/lib/blog/blog-metadata';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { getRequestOrigin } from '@/lib/request-origin';
import { requireMarketingBrandForCurrentRequest } from '@/lib/unstoppable-marketing-brand';

interface BlogPageParams {
  params: Promise<{ page: string }>;
}

/**
 * Only unpadded positive integers are pages. `01`, `1.0`, `-2`, and `two` all
 * 404 rather than coercing, so a single page slice is not reachable through a
 * family of near-miss URLs.
 */
const PAGE_SEGMENT = /^[1-9][0-9]*$/;

function parsePageSegment(segment: string): number | undefined {
  return PAGE_SEGMENT.test(segment) ? Number(segment) : undefined;
}

export async function generateMetadata({
  params,
}: BlogPageParams): Promise<Metadata> {
  const [{ page }, brand, origin] = await Promise.all([
    params,
    requireMarketingBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  const pageNumber = parsePageSegment(page);
  if (pageNumber === undefined) {
    return buildBlogMetadata({
      brand,
      follow: false,
      index: false,
      origin,
      path: '/blog',
      title: 'Blog',
    });
  }
  return buildBlogMetadata({
    brand,
    description: BLOG_INDEX_DESCRIPTION,
    origin,
    path: pageNumber === 1 ? '/blog' : `/blog/page/${pageNumber}`,
    title: `Blog · Page ${pageNumber}`,
  });
}

/**
 * `/blog/page/<n>` — paginated index.
 *
 * Page 1 permanently redirects to `/blog` so the first slice has exactly one
 * URL. The brand gate runs first: a brand that does not own this section gets a
 * 404 rather than a redirect that advertises the section exists.
 */
export default async function BlogPaginatedIndexPage({
  params,
}: BlogPageParams): Promise<JSX.Element> {
  const [{ page }, , { autoActivateSignups, pendingSession }] =
    await Promise.all([
      params,
      requireMarketingBrandForCurrentRequest(),
      resolveMarketingChromeFlags(),
    ]);
  const pageNumber = parsePageSegment(page);
  if (pageNumber === undefined) notFound();
  if (pageNumber === 1) permanentRedirect('/blog');
  const posts = publishedBlogPosts();
  const postPage = paginateBlogPosts(posts, pageNumber);
  if (postPage === undefined) notFound();
  return (
    <UnstoppableMarketingShell
      autoActivateSignups={autoActivateSignups}
      pendingSession={pendingSession}
    >
      <BlogIndex allPosts={posts} postPage={postPage} />
    </UnstoppableMarketingShell>
  );
}
