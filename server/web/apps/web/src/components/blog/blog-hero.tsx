import Link from 'next/link';
import type { JSX } from 'react';
import { ContentSearchForm } from '@/components/support/support-search-form';
import { BLOG_POST_KINDS, type BlogPostKind } from '@/lib/blog/blog-kinds';
import { BLOG_CATEGORY_INDEX_PATH } from '@/lib/blog/blog-paths';
import { blogSearchHref } from '@/lib/blog/blog-search';
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';
import styles from '@/components/blog/blog-lander.module.css';

export const BLOG_INDEX_TITLE = 'Blog';
const BLOG_INDEX_HEADING = 'Practical guidance for working with AI agents';
export const BLOG_INDEX_DESCRIPTION =
  'Practical guidance for building and working with AI agents.';

export interface BlogSearchBoxProps {
  query?: string;
  /** The `?type=` filter a new search keeps, if any. */
  kindParam?: string;
}

/** `/blog`'s search form: a GET form to `/blog?q=…`. */
export function BlogSearchBox({
  kindParam,
  query = '',
}: BlogSearchBoxProps): JSX.Element {
  return (
    <ContentSearchForm
      action="/blog"
      clearHref={blogSearchHref({ kindParam, query: '' })}
      hiddenFields={kindParam === undefined ? {} : { type: kindParam }}
      idPrefix="blog-search"
      label="Search posts"
      placeholder="Search posts"
      query={query}
    />
  );
}

export interface BlogHeroProps {
  /** Published posts in total. */
  postCount: number;
  kindCounts: Readonly<Record<BlogPostKind, number>>;
}

/** The lander's hero: heading, post count, search, and browse links. */
export function BlogHero({
  kindCounts,
  postCount,
}: BlogHeroProps): JSX.Element {
  return (
    <header data-testid="blog-hero">
      <span className={marketingStyles.eyebrow}>{BLOG_INDEX_TITLE}</span>
      <h1
        className={`${marketingStyles.heroHeading ?? ''} ${styles.heroHeading ?? ''}`}
      >
        {BLOG_INDEX_HEADING}
      </h1>
      <p className={`${styles.lead ?? ''} text-m`}>
        {`${postCount} ${postCount === 1 ? 'post' : 'posts'} on working with AI agents, what’s new in the app, and how it compares with other tools.`}
      </p>
      <BlogSearchBox />
      <nav aria-label="Browse posts" className={styles.browse}>
        <span>Browse</span>
        {BLOG_POST_KINDS.map(({ kind, label, param }) => (
          <Link
            className={styles.browseLink}
            data-testid={`blog-browse-${param}`}
            href={blogSearchHref({ kindParam: param, query: '' })}
            key={kind}
          >
            {label} <span className={styles.count}>{kindCounts[kind]}</span>
          </Link>
        ))}
        <Link className={styles.browseLink} href={BLOG_CATEGORY_INDEX_PATH}>
          All topics
        </Link>
      </nav>
    </header>
  );
}
