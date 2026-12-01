import type { JSX } from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { RouteJsonLd } from '@/components/seo/json-ld';
import {
  buildWebPageJsonLd,
  buildBreadcrumbJsonLd,
  buildItemListJsonLd,
} from '@/lib/seo/structured-data';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';
import { publishedBlogPosts } from '@/lib/blog/blog-corpus';
import { buildBlogMetadata } from '@/lib/blog/blog-metadata';
import {
  BLOG_CATEGORY_INDEX_PATH,
  blogCategoryPath,
} from '@/lib/blog/blog-paths';
import { blogTagCounts, blogTagLabel } from '@/lib/blog/blog-presentation';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { getRequestOrigin } from '@/lib/request-origin';
import { requireMarketingBrandForCurrentRequest } from '@/lib/unstoppable-marketing-brand';
import { EmptyState } from '@canopy/ui-shared/primitives/StatusBlocks';

const TAGS_TITLE = 'Topics';
const TAGS_DESCRIPTION = 'Every topic covered on the blog, with post counts.';

export async function generateMetadata(): Promise<Metadata> {
  const [brand, origin] = await Promise.all([
    requireMarketingBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  return buildBlogMetadata({
    brand,
    description: TAGS_DESCRIPTION,
    origin,
    path: BLOG_CATEGORY_INDEX_PATH,
    title: TAGS_TITLE,
  });
}

/**
 * `/blog/categories` — category directory backed by frontmatter tags.
 *
 * Only tags that carry a published post are listed. An allowlisted tag with
 * nothing behind it would link to an archive that 404s.
 */
export default async function BlogTagsPage(): Promise<JSX.Element> {
  const [, { autoActivateSignups, pendingSession }] = await Promise.all([
    requireMarketingBrandForCurrentRequest(),
    resolveMarketingChromeFlags(),
  ]);
  const counts = blogTagCounts(publishedBlogPosts());
  return (
    <UnstoppableMarketingShell
      autoActivateSignups={autoActivateSignups}
      pendingSession={pendingSession}
    >
      <RouteJsonLd
        entities={[
          buildWebPageJsonLd({
            canonicalPath: BLOG_CATEGORY_INDEX_PATH,
            name: TAGS_TITLE,
            description: TAGS_DESCRIPTION,
            type: 'CollectionPage',
          }),
          buildBreadcrumbJsonLd([
            { name: 'Blog', canonicalPath: '/blog' },
            { name: TAGS_TITLE, canonicalPath: BLOG_CATEGORY_INDEX_PATH },
          ]),
          buildItemListJsonLd(
            counts.map(({ tag }) => ({
              name: blogTagLabel(tag),
              canonicalPath: blogCategoryPath(tag),
            })),
          ),
        ]}
      />
      <div className={marketingStyles.pageHero} data-testid="blog-tags-index">
        <div className="flex flex-col gap-8">
          <header className="flex flex-col gap-4">
            <div>
              <span className={marketingStyles.eyebrow}>Blog</span>
              <h1 className={marketingStyles.heroHeading}>{TAGS_TITLE}</h1>
            </div>
            <p className="fg-secondary max-w-2xl text-lg">{TAGS_DESCRIPTION}</p>
          </header>
          {counts.length === 0 ? (
            <div className="min-w-0">
              <EmptyState
                inset="none"
                title="No topics yet"
                subtitle="Check back soon."
                testId="blog-tags-empty"
              />
            </div>
          ) : (
            <ul
              className="flex flex-col gap-3 p-0 m-0 list-none"
              data-tag-count={counts.length}
              data-testid="blog-tags-list"
            >
              {counts.map(({ count, tag }) => (
                <li key={tag}>
                  <Link
                    className="fg-primary no-underline"
                    data-testid={`blog-tags-entry-${tag}`}
                    href={blogCategoryPath(tag)}
                  >
                    {blogTagLabel(tag)}
                  </Link>
                  <span className="fg-tertiary text-s">
                    {` · ${count} ${count === 1 ? 'post' : 'posts'}`}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="fg-secondary m-0 text-s">
            <Link className="fg-accent no-underline" href="/blog">
              ← All posts
            </Link>
          </p>
        </div>
      </div>
    </UnstoppableMarketingShell>
  );
}
