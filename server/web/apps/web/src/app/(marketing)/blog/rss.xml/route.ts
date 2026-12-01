import { getMarketingContent } from '@/content/unstoppable-product-pages';
import { BLOG_AUTHORS } from '@/content/blog/authors';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { publishedBlogPosts } from '@/lib/blog/blog-corpus';
import { buildBlogFeed, shouldServeBlogFeed } from '@/lib/blog/blog-feed';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { isSearchIndexingEnabled } from '@/lib/robots-policy';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  const indexingEnabled = isSearchIndexingEnabled();
  if (!indexingEnabled) {
    return new Response('Not found', { status: 404 });
  }

  const brand = await getBrandForCurrentRequest();
  const marketingSurfaceAvailable =
    hasMarketingSurface(brand) && getMarketingContent(brand.id) !== undefined;

  if (
    !shouldServeBlogFeed({
      indexingEnabled,
      hasMarketingSurface: marketingSurfaceAvailable,
    })
  ) {
    return new Response('Not found', { status: 404 });
  }

  return new Response(buildBlogFeed(publishedBlogPosts(), BLOG_AUTHORS), {
    headers: {
      'Cache-Control': 'public, max-age=300, s-maxage=900',
      'Content-Type': 'application/rss+xml; charset=utf-8',
    },
  });
}
