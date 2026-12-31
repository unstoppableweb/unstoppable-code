import Link from 'next/link';
import type { JSX } from 'react';

export interface BlogPaginationProps {
  page: number;
  pageCount: number;
}

function pageHref(page: number): string {
  return page <= 1 ? '/blog' : `/blog/page/${page}`;
}

export function BlogPagination({
  page,
  pageCount,
}: BlogPaginationProps): JSX.Element | null {
  if (pageCount <= 1) return null;
  const previous = page > 1 ? page - 1 : undefined;
  const next = page < pageCount ? page + 1 : undefined;
  return (
    <nav
      aria-label="Blog pagination"
      className="flex items-center justify-between gap-4"
      data-testid="blog-pagination"
    >
      {previous === undefined ? (
        <span />
      ) : (
        <Link
          className="fg-accent no-underline"
          data-testid="blog-pagination-previous"
          href={pageHref(previous)}
          rel="prev"
        >
          ← Newer posts
        </Link>
      )}
      <span
        className="fg-secondary text-s"
        data-testid="blog-pagination-status"
      >
        {`Page ${page} of ${pageCount}`}
      </span>
      {next === undefined ? (
        <span />
      ) : (
        <Link
          className="fg-accent no-underline"
          data-testid="blog-pagination-next"
          href={pageHref(next)}
          rel="next"
        >
          Older posts →
        </Link>
      )}
    </nav>
  );
}
