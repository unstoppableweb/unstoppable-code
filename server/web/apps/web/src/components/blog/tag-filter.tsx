import Link from 'next/link';
import type { JSX } from 'react';
import { blogCategoryPath } from '@/lib/blog/blog-paths';
import { blogTagLabel } from '@/lib/blog/blog-presentation';

export interface TagFilterProps {
  tags: readonly string[];
  /** Tag currently being filtered on, rendered as the selected chip. */
  activeTag?: string;
  /** Optional "all posts" chip linking back to the unfiltered index. */
  showAllLink?: boolean;
  /**
   * Overrides the automation hook. Article cards each render their own tag row,
   * so the default id would appear many times on one index page.
   */
  testId?: string;
}

/** Row of tag chips linking into the tag archives. */
export function TagFilter({
  activeTag,
  showAllLink = false,
  tags,
  testId = 'blog-tag-filter',
}: TagFilterProps): JSX.Element | null {
  if (tags.length === 0) return null;
  return (
    <nav aria-label="Filter posts by tag" data-testid={testId}>
      <ul className="flex flex-wrap gap-2 p-0 m-0 list-none">
        {showAllLink && (
          <li>
            <Link
              className={`inline-flex rounded-full border px-3 py-1 text-s no-underline ${
                activeTag === undefined
                  ? 'border-line-accent fg-accent'
                  : 'fg-secondary'
              }`}
              data-testid="blog-tag-chip-all"
              href="/blog"
            >
              All posts
            </Link>
          </li>
        )}
        {tags.map((tag) => (
          <li key={tag}>
            <Link
              aria-current={tag === activeTag ? 'page' : undefined}
              className={`inline-flex rounded-full border px-3 py-1 text-s no-underline ${
                tag === activeTag
                  ? 'border-line-accent fg-accent'
                  : 'fg-secondary'
              }`}
              data-testid={`blog-tag-chip-${tag}`}
              href={blogCategoryPath(tag)}
            >
              {blogTagLabel(tag)}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
