import { BLOG_AUTHORS, type BlogAuthor } from '@/content/blog/authors';
import { BLOG_TAG_LABELS } from '@/content/blog/tags';
import { blogCanonicalOrigin } from '@/lib/blog/blog-origin';

export function blogCanonicalUrl(
  path: string,
  origin: string = blogCanonicalOrigin(),
): string {
  return new URL(path, origin).toString();
}

export function resolveBlogAuthor(
  id: string,
  authors: Readonly<Record<string, BlogAuthor>> = BLOG_AUTHORS,
): BlogAuthor | undefined {
  return Object.hasOwn(authors, id) ? authors[id] : undefined;
}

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

export function formatBlogShortDate(isoDate: string): string {
  return formatIsoDate(isoDate, BLOG_SHORT_DATE_FORMAT);
}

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
