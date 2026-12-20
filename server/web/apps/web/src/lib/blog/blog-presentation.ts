import { BLOG_AUTHORS, type BlogAuthor } from '@/content/blog/authors';
import { BLOG_TAG_LABELS } from '@/content/blog/tags';
import { blogCanonicalOrigin } from '@/lib/blog/blog-origin';

/**
 * Absolute canonical URL for a blog path.
 *
 * Blog canonicals are pinned to the deployment's configured canonical origin
 * regardless of which alias host served the request, so the section does not
 * need re-canonicalizing when it moves hosts. Never derive these from the
 * request origin. The injected parameter keeps callers unit-testable without
 * mutating `process.env`.
 */
export function blogCanonicalUrl(
  path: string,
  origin: string = blogCanonicalOrigin(),
): string {
  return new URL(path, origin).toString();
}

/**
 * Author registry lookup guarded with `Object.hasOwn` so a URL segment like
 * `constructor` or `toString` resolves to "no such author" instead of a
 * prototype-chain value.
 */
export function resolveBlogAuthor(
  id: string,
  authors: Readonly<Record<string, BlogAuthor>> = BLOG_AUTHORS,
): BlogAuthor | undefined {
  return Object.hasOwn(authors, id) ? authors[id] : undefined;
}

/**
 * One shared UTC formatter. Post dates are calendar dates with no time zone, so
 * formatting them in the runtime's local zone would render the previous day for
 * anyone west of UTC and make server and client markup disagree.
 */
const BLOG_DATE_FORMAT = new Intl.DateTimeFormat('en-US', {
  day: 'numeric',
  month: 'long',
  timeZone: 'UTC',
  year: 'numeric',
});

const BLOG_SHORT_DATE_FORMAT = new Intl.DateTimeFormat('en-US', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
  year: 'numeric',
});

function formatIsoDate(isoDate: string, format: Intl.DateTimeFormat): string {
  const parsed = new Date(`${isoDate}T00:00:00.000Z`);
  return Number.isNaN(parsed.valueOf()) ? isoDate : format.format(parsed);
}

export function formatBlogDate(isoDate: string): string {
  return formatIsoDate(isoDate, BLOG_DATE_FORMAT);
}

/** `Dec 16, 2026`, for the dense post list's date column. */
export function formatBlogShortDate(isoDate: string): string {
  return formatIsoDate(isoDate, BLOG_SHORT_DATE_FORMAT);
}

/**
 * Human label for a kebab-case tag id (`ai-agents` -> `AI Agents`).
 *
 * Registered overrides in {@link BLOG_TAG_LABELS} win; everything else falls
 * back to per-segment title case (`developer-tools` -> `Developer Tools`).
 *
 * `Object.hasOwn` for the same reason {@link resolveBlogAuthor} uses it: this
 * receives raw URL segments, so `labels['toString']` would otherwise render a
 * function into an archive heading.
 */
export function blogTagLabel(
  tag: string,
  labels: Readonly<Record<string, string>> = BLOG_TAG_LABELS,
): string {
  if (Object.hasOwn(labels, tag)) {
    return labels[tag];
  }
  return tag
    .split('-')
    .filter((word) => word.length > 0)
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join(' ');
}

export interface BlogTagCount {
  tag: string;
  count: number;
}

/** Tags that carry at least one published post, most-used first. */
export function blogTagCounts(
  posts: readonly { readonly tags: readonly string[] }[],
): BlogTagCount[] {
  const counts = new Map<string, number>();
  for (const post of posts) {
    for (const tag of post.tags) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort(
      (left, right) =>
        right.count - left.count || left.tag.localeCompare(right.tag),
    );
}
