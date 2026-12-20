import type { BlogPost } from '@/lib/blog/blog-schema';

/**
 * What a post is, derived from its tags so authors add nothing new. Checked in
 * order, so every post has exactly one kind: a comparison tagged `education`
 * is still a comparison.
 */
export type BlogPostKind = 'comparison' | 'guide' | 'product-update';

interface BlogPostKindInfo {
  readonly kind: BlogPostKind;
  /** The `?type=` value that filters to this kind. */
  readonly param: string;
  /** Plural, for filters and headings. */
  readonly label: string;
  /** Singular, for a post's own label. */
  readonly singular: string;
}

/** Filter and browse order. */
export const BLOG_POST_KINDS: readonly BlogPostKindInfo[] = [
  { kind: 'guide', param: 'guides', label: 'Guides', singular: 'Guide' },
  {
    kind: 'product-update',
    param: 'product-updates',
    label: 'Product updates',
    singular: 'Product update',
  },
  {
    kind: 'comparison',
    param: 'comparisons',
    label: 'Comparisons',
    singular: 'Comparison',
  },
];

export function blogPostKind(post: Pick<BlogPost, 'tags'>): BlogPostKind {
  if (post.tags.includes('tool-comparisons')) return 'comparison';
  if (post.tags.includes('education')) return 'guide';
  return 'product-update';
}

export function blogPostKindInfo(kind: BlogPostKind): BlogPostKindInfo {
  const info = BLOG_POST_KINDS.find((candidate) => candidate.kind === kind);
  if (info === undefined) {
    throw new Error(`Unknown blog post kind "${kind}".`);
  }
  return info;
}

/** The kind a `?type=` parameter names, or undefined for anything else. */
export function parseBlogKindParam(
  value: string | readonly string[] | undefined,
): BlogPostKind | undefined {
  const raw = typeof value === 'string' ? value : value?.[0];
  return BLOG_POST_KINDS.find(({ param }) => param === raw)?.kind;
}

export function blogPostsOfKind(
  posts: readonly BlogPost[],
  kind: BlogPostKind,
): BlogPost[] {
  return posts.filter((post) => blogPostKind(post) === kind);
}

/** Posts per kind, every kind present even at zero. */
export function blogKindCounts(
  posts: readonly Pick<BlogPost, 'tags'>[],
): Record<BlogPostKind, number> {
  const counts: Record<BlogPostKind, number> = {
    comparison: 0,
    guide: 0,
    'product-update': 0,
  };
  for (const post of posts) counts[blogPostKind(post)] += 1;
  return counts;
}
