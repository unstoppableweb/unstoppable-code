import { EmptyState } from '@canopy/ui-shared/primitives/StatusBlocks';
import { SearchXIcon } from '@canopy/ui-shared/icons/AppIcons';
import Link from 'next/link';
import type { JSX } from 'react';
import { BlogSearchBox } from '@/components/blog/blog-hero';
import { HighlightedText } from '@/components/blog/highlighted-text';
import { BLOG_AUTHORS } from '@/content/blog/authors';
import {
  BLOG_POST_KINDS,
  blogPostKind,
  blogPostKindInfo,
  type BlogPostKind,
} from '@/lib/blog/blog-kinds';
import { blogArticlePath } from '@/lib/blog/blog-paths';
import {
  formatBlogDate,
  resolveBlogAuthor,
} from '@/lib/blog/blog-presentation';
import { blogSearchHref, type BlogSearchPage } from '@/lib/blog/blog-search';
import { SUPPORT_INDEX_PATH } from '@/lib/support/support-paths';
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';
import styles from '@/components/blog/blog-lander.module.css';

export interface BlogSearchResultsProps {
  /** Trimmed query; empty when browsing a kind. */
  query: string;
  kind?: BlogPostKind;
  searchPage: BlogSearchPage;
}

function postCount(count: number): string {
  return `${count} ${count === 1 ? 'post' : 'posts'}`;
}

function resultsHeading(
  query: string,
  kind: BlogPostKind | undefined,
  total: number,
): string {
  if (query !== '') {
    return `${postCount(total)} ${total === 1 ? 'matches' : 'match'} “${query}”`;
  }
  return kind === undefined ? postCount(total) : blogPostKindInfo(kind).label;
}

/** `/blog?q=…&type=…`: ranked results, or one kind's posts, newest first. */
export function BlogSearchResults({
  kind,
  query,
  searchPage,
}: BlogSearchResultsProps): JSX.Element {
  const kindParam =
    kind === undefined ? undefined : blogPostKindInfo(kind).param;
  const allCount = Object.values(searchPage.kindCounts).reduce(
    (sum, count) => sum + count,
    0,
  );
  const { page, pageCount } = searchPage;
  return (
    <div className={marketingStyles.pageHero} data-testid="blog-search">
      <header>
        <span className={marketingStyles.eyebrow}>
          <Link href="/blog">Blog</Link>
        </span>
        <BlogSearchBox kindParam={kindParam} query={query} />
      </header>
      <div className={styles.resultsHead}>
        <h1 className={styles.resultsTitle} data-testid="blog-search-heading">
          {resultsHeading(query, kind, searchPage.total)}
        </h1>
        <nav aria-label="Filter results" className={styles.segments}>
          {/* Without a query, "All" is the lander, which lists every post. */}
          <Link
            aria-current={kind === undefined ? 'page' : undefined}
            className={styles.segment}
            data-testid="blog-search-filter-all"
            href={blogSearchHref({ query })}
          >
            All <span className={styles.count}>{allCount}</span>
          </Link>
          {BLOG_POST_KINDS.map((info) => (
            <Link
              aria-current={info.kind === kind ? 'page' : undefined}
              className={styles.segment}
              data-testid={`blog-search-filter-${info.param}`}
              href={blogSearchHref({ kindParam: info.param, query })}
              key={info.kind}
            >
              {info.label}{' '}
              <span className={styles.count}>
                {searchPage.kindCounts[info.kind]}
              </span>
            </Link>
          ))}
        </nav>
      </div>
      {searchPage.total === 0 ? (
        <EmptyState
          action={
            <span className={styles.emptyActions}>
              <Link
                className={styles.accentLink}
                href={
                  query === ''
                    ? '/blog'
                    : blogSearchHref({ kindParam, query: '' })
                }
              >
                {query === '' ? 'All posts' : 'Clear search'}
              </Link>
              {query !== '' && (
                <Link
                  className={styles.accentLink}
                  href={`${SUPPORT_INDEX_PATH}?${new URLSearchParams({ q: query }).toString()}`}
                >
                  Search support articles
                </Link>
              )}
            </span>
          }
          icon={
            <span aria-hidden className="fg-tertiary">
              <SearchXIcon size="xl" />
            </span>
          }
          spacing="relaxed"
          testId="blog-search-empty"
          title={
            query === '' ? 'Nothing here yet.' : 'Try fewer or different words.'
          }
          titleWeight="normal"
        />
      ) : (
        <ol className={styles.results} data-testid="blog-search-result-list">
          {searchPage.results.map(({ post, snippet, title }) => {
            const author = resolveBlogAuthor(post.author, BLOG_AUTHORS);
            return (
              <li className={styles.result} key={post.slug}>
                <Link
                  className={styles.resultLink}
                  data-testid={`blog-search-result-${post.slug}`}
                  href={blogArticlePath(post)}
                >
                  <span className={styles.resultTitle}>
                    <HighlightedText
                      markClassName={styles.titleMark}
                      segments={title}
                    />
                  </span>
                  <span className={styles.snippet}>
                    <HighlightedText
                      markClassName={styles.mark}
                      segments={snippet}
                    />
                  </span>
                  <span className={styles.meta}>
                    {blogPostKindInfo(blogPostKind(post)).singular}
                    {author !== undefined && ` · ${author.name}`}
                    {' · '}
                    <time dateTime={post.date}>
                      {formatBlogDate(post.date)}
                    </time>
                  </span>
                </Link>
              </li>
            );
          })}
        </ol>
      )}
      {pageCount > 1 && (
        <nav aria-label="Search result pages" className={styles.pager}>
          {page > 1 ? (
            <Link
              className={styles.moreLink}
              href={blogSearchHref({ kindParam, page: page - 1, query })}
              rel="prev"
            >
              ← Previous
            </Link>
          ) : (
            <span />
          )}
          <span className={styles.quiet}>{`Page ${page} of ${pageCount}`}</span>
          {page < pageCount ? (
            <Link
              className={styles.moreLink}
              data-testid="blog-search-next"
              href={blogSearchHref({ kindParam, page: page + 1, query })}
              rel="next"
            >
              {query === '' ? 'Older posts →' : 'More results →'}
            </Link>
          ) : (
            <span />
          )}
        </nav>
      )}
    </div>
  );
}
