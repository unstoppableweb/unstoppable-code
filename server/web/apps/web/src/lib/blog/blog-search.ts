import { BLOG_PAGE_SIZE, publishedBlogPosts } from '@/lib/blog/blog-corpus';
import {
  blogKindCounts,
  blogPostKind,
  type BlogPostKind,
} from '@/lib/blog/blog-kinds';
import type { BlogPost } from '@/lib/blog/blog-schema';
import {
  highlightTerms,
  searchContent,
  type HighlightSegment,
} from '@/lib/markdown-content/content-search';

interface BlogSearchResult {
  readonly post: BlogPost;
  readonly title: readonly HighlightSegment[];
  readonly snippet: readonly HighlightSegment[];
}

export interface BlogSearchPage {
  readonly results: readonly BlogSearchResult[];
  readonly kindCounts: Readonly<Record<BlogPostKind, number>>;
  readonly total: number;
  readonly page: number;
  readonly pageCount: number;
  readonly pageOutOfRange: boolean;
}

interface BlogSearchOptions {
  readonly query: string;
  readonly kind?: BlogPostKind;
  readonly page?: number;
  readonly posts?: readonly BlogPost[];
  readonly pageSize?: number;
}

function newerFirst(left: BlogPost, right: BlogPost): number {
  return (
    right.date.localeCompare(left.date) || left.slug.localeCompare(right.slug)
  );
}

export function searchBlogPosts({
  kind,
  page = 1,
  pageSize = BLOG_PAGE_SIZE,
  posts,
  query,
}: BlogSearchOptions): BlogSearchPage {
  const published = posts ?? publishedBlogPosts();
  const matches: BlogSearchResult[] =
    query === ''
      ? published.map((post) => ({
          post,
          snippet: [{ text: post.description, match: false }],
          title: highlightTerms(post.title, []),
        }))
      : searchContent(query, published, newerFirst).map(
          ({ item, snippet, title }) => ({ post: item, snippet, title }),
        );
  const kindCounts = blogKindCounts(matches.map(({ post }) => post));
  const filtered =
    kind === undefined
      ? matches
      : matches.filter(({ post }) => blogPostKind(post) === kind);
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const requested = Number.isSafeInteger(page) && page >= 1 ? page : 1;
  const current = Math.min(requested, pageCount);
  const start = (current - 1) * pageSize;
  return {
    kindCounts,
    page: current,
    pageCount,
    pageOutOfRange: requested > pageCount,
    results: filtered.slice(start, start + pageSize),
    total: filtered.length,
  };
}

export function parseBlogSearchPage(
  value: string | readonly string[] | undefined,
): number {
  const raw = typeof value === 'string' ? value : value?.[0];
  return raw !== undefined && /^[1-9][0-9]{0,4}$/.test(raw) ? Number(raw) : 1;
}

interface BlogSearchHrefOptions {
  readonly query: string;
  readonly kindParam?: string;
  readonly page?: number;
}

export function blogSearchHref({
  kindParam,
  page,
  query,
}: BlogSearchHrefOptions): string {
  const params = new URLSearchParams();
  if (query !== '') params.set('q', query);
  if (kindParam !== undefined) params.set('type', kindParam);
  if (page !== undefined && page > 1) params.set('page', String(page));
  const search = params.toString();
  return search === '' ? '/blog' : `/blog?${search}`;
}
