import type { JSX } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import {
  BLOG_INDEX_DESCRIPTION,
  BLOG_INDEX_TITLE,
  BlogIndex,
} from '@/components/blog/blog-index';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import { paginateBlogPosts, publishedBlogPosts } from '@/lib/blog/blog-corpus';
import { buildBlogMetadata } from '@/lib/blog/blog-metadata';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { getRequestOrigin } from '@/lib/request-origin';
import { requireMarketingBrandForCurrentRequest } from '@/lib/unstoppable-marketing-brand';

export async function generateMetadata(): Promise<Metadata> {
  const [brand, origin] = await Promise.all([
    requireMarketingBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  return buildBlogMetadata({
    brand,
    description: BLOG_INDEX_DESCRIPTION,
    origin,
    path: '/blog',
    title: BLOG_INDEX_TITLE,
  });
}

/**
 * `/blog` — newest-first index, first page.
 *
 * No `generateStaticParams` / static export anywhere in this section: the brand
 * gate reads `headers()`, which forces dynamic rendering regardless.
 */
export default async function BlogIndexPage(): Promise<JSX.Element> {
  const [, { autoActivateSignups, pendingSession }] = await Promise.all([
    requireMarketingBrandForCurrentRequest(),
    resolveMarketingChromeFlags(),
  ]);
  const posts = publishedBlogPosts();
  const postPage = paginateBlogPosts(posts, 1);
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
