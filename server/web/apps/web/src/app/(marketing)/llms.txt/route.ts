import { BLOG_POSTS } from '@/content/blog/generated/posts';
import { SUPPORT_ARTICLES } from '@/content/support/generated/articles';
import { getMarketingContent } from '@/content/unstoppable-product-pages';
import { blogCanonicalOrigin } from '@/lib/blog/blog-origin';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { isReleaseNotesEnabledForAnonymousVisitor } from '@/lib/feature-flags/release-notes';
import { homepageShareDescriptionForBrand } from '@/lib/landing-copy';
import { buildLlmsTxt } from '@/lib/llms-txt';
import {
  hasMarketingSurface,
  sourceRepositoryFor,
} from '@/lib/marketing-surface';
import { getRequestOrigin } from '@/lib/request-origin';
import { isSearchIndexingEnabled } from '@/lib/robots-policy';

export const dynamic = 'force-dynamic';

function notFound(): Response {
  return new Response('Not found\n', {
    status: 404,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export async function GET(): Promise<Response> {
  if (!isSearchIndexingEnabled()) return notFound();
  const brand = await getBrandForCurrentRequest();
  if (!hasMarketingSurface(brand)) return notFound();
  const content = getMarketingContent(brand.id);
  if (content === undefined) return notFound();

  const [origin, releaseNotesEnabled] = await Promise.all([
    getRequestOrigin(),
    isReleaseNotesEnabledForAnonymousVisitor(),
  ]);
  const body = buildLlmsTxt({
    brand,
    brandName: brand.displayName,
    summary: homepageShareDescriptionForBrand(brand),
    content,
    origin,
    blogOrigin: blogCanonicalOrigin(),
    releaseNotesEnabled,
    blogPosts: BLOG_POSTS,
    supportArticles: SUPPORT_ARTICLES,
    sourceRepository: sourceRepositoryFor(brand),
  });
  return new Response(body, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=300, s-maxage=900',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
