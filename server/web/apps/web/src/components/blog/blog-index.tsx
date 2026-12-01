import Link from 'next/link';
import type { JSX } from 'react';
import { ArticleList } from '@/components/blog/article-list';
import { BlogPagination } from '@/components/blog/blog-pagination';
import { JsonLd } from '@/components/blog/json-ld';
import { TagFilter } from '@/components/blog/tag-filter';
import { buildBlogJsonLd } from '@/lib/blog/blog-jsonld';
import { BLOG_CATEGORY_INDEX_PATH } from '@/lib/blog/blog-paths';
import { blogTagCounts } from '@/lib/blog/blog-presentation';
import type { BlogPostPage } from '@/lib/blog/blog-corpus';
import type { BlogPost } from '@/lib/blog/blog-schema';
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';

export const BLOG_INDEX_TITLE = 'Blog';
export const BLOG_INDEX_DESCRIPTION =
  'Practical guidance for building and working with AI agents.';

export interface BlogIndexProps {
  /** Current page slice, produced by `paginateBlogPosts`. */
  postPage: BlogPostPage;
  /** Full published corpus, used for the tag rail and index JSON-LD. */
  allPosts: readonly BlogPost[];
}

/** `/blog` and `/blog/page/<n>` render through this one view. */
export function BlogIndex({ allPosts, postPage }: BlogIndexProps): JSX.Element {
  const tags = blogTagCounts(allPosts).map(({ tag }) => tag);
  return (
    <div className={marketingStyles.pageHero} data-testid="blog-index">
      <JsonLd testId="blog-index-jsonld" value={buildBlogJsonLd(allPosts)} />
      <div className="flex flex-col gap-8">
        <header className="flex flex-col gap-4">
          <div>
            <h1 className={marketingStyles.heroHeading}>{BLOG_INDEX_TITLE}</h1>
          </div>
          <p className="fg-secondary max-w-2xl text-lg">
            {BLOG_INDEX_DESCRIPTION}
          </p>
        </header>
        <div className="flex flex-col gap-8">
          <TagFilter showAllLink tags={tags} />
          <ArticleList posts={postPage.items} />
          <BlogPagination page={postPage.page} pageCount={postPage.pageCount} />
          <p className="fg-secondary m-0 text-s">
            <Link
              className="fg-accent no-underline"
              href={BLOG_CATEGORY_INDEX_PATH}
            >
              Browse all topics
            </Link>
            {' · '}
            <Link className="fg-accent no-underline" href="/blog/rss.xml">
              RSS feed
            </Link>
          </p>
        </div>
      </div>
    </div>
  );
}
