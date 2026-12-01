import type { JSX } from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArticleList } from '@/components/blog/article-list';
import { TagFilter } from '@/components/blog/tag-filter';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';
import {
  publishedBlogPosts,
  publishedBlogPostsByTag,
} from '@/lib/blog/blog-corpus';
import { buildBlogMetadata } from '@/lib/blog/blog-metadata';
import {
  BLOG_CATEGORY_INDEX_PATH,
  blogCategoryPath,
} from '@/lib/blog/blog-paths';
import { blogTagCounts, blogTagLabel } from '@/lib/blog/blog-presentation';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { getRequestOrigin } from '@/lib/request-origin';
import { requireMarketingBrandForCurrentRequest } from '@/lib/unstoppable-marketing-brand';
import { RouteJsonLd } from '@/components/seo/json-ld';
import {
  buildBreadcrumbJsonLd,
  buildWebPageJsonLd,
} from '@/lib/seo/structured-data';

interface BlogCategoryParams {
  params: Promise<{ category: string }>;
}

export async function generateMetadata({
  params,
}: BlogCategoryParams): Promise<Metadata> {
  const [{ category }, brand, origin] = await Promise.all([
    params,
    requireMarketingBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  const posts = publishedBlogPostsByTag(category);
  if (posts.length === 0) {
    return buildBlogMetadata({
      brand,
      follow: false,
      index: false,
      origin,
      path: BLOG_CATEGORY_INDEX_PATH,
      title: 'Topics',
    });
  }
  return buildBlogMetadata({
    brand,
    description: `Posts tagged ${blogTagLabel(category)}.`,
    origin,
    path: blogCategoryPath(category),
    tags: [category],
    title: blogTagLabel(category),
  });
}

/**
 * `/blog/categories/<category>` — category archive backed by a tag.
 *
 * Membership is decided by `publishedBlogPostsByTag`, whose index is built with
 * `Object.create(null)` + `Object.hasOwn`, so `constructor` and `__proto__` are
 * empty archives (404) rather than prototype hits.
 */
export default async function BlogTagArchivePage({
  params,
}: BlogCategoryParams): Promise<JSX.Element> {
  const [{ category }, , { autoActivateSignups, pendingSession }] =
    await Promise.all([
      params,
      requireMarketingBrandForCurrentRequest(),
      resolveMarketingChromeFlags(),
    ]);
  const posts = publishedBlogPostsByTag(category);
  if (posts.length === 0) notFound();
  const allTags = blogTagCounts(publishedBlogPosts()).map((entry) => entry.tag);
  return (
    <UnstoppableMarketingShell
      autoActivateSignups={autoActivateSignups}
      pendingSession={pendingSession}
    >
      <RouteJsonLd
        entities={[
          buildWebPageJsonLd({
            canonicalPath: blogCategoryPath(category),
            name: blogTagLabel(category),
            type: 'CollectionPage',
          }),
          buildBreadcrumbJsonLd([
            { name: 'Blog', canonicalPath: '/blog' },
            { name: 'Topics', canonicalPath: BLOG_CATEGORY_INDEX_PATH },
            {
              name: blogTagLabel(category),
              canonicalPath: blogCategoryPath(category),
            },
          ]),
        ]}
      />
      <div
        className={marketingStyles.pageHero}
        data-testid={`blog-tag-archive-${category}`}
      >
        <div className="flex flex-col gap-8">
          <header className="flex flex-col gap-4">
            <div>
              <span className={marketingStyles.eyebrow}>Topic</span>
              <h1 className={marketingStyles.heroHeading}>
                {blogTagLabel(category)}
              </h1>
            </div>
            <p className="fg-secondary max-w-2xl text-lg">
              {`${posts.length} ${posts.length === 1 ? 'post' : 'posts'} tagged ${blogTagLabel(category)}.`}
            </p>
          </header>
          <div className="flex flex-col gap-8">
            <TagFilter activeTag={category} showAllLink tags={allTags} />
            <ArticleList posts={posts} />
            <p className="fg-secondary m-0 text-s">
              <Link
                className="fg-accent no-underline"
                href={BLOG_CATEGORY_INDEX_PATH}
              >
                Browse all topics
              </Link>
            </p>
          </div>
        </div>
      </div>
    </UnstoppableMarketingShell>
  );
}
