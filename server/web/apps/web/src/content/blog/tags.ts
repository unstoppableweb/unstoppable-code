/**
 * Tags accepted in blog frontmatter. Additions are deliberate and reviewed.
 *
 * Every entry becomes an indexable `/blog/categories/<tag>` archive, so this is
 * a URL-space decision rather than a taxonomy exercise: a large tag set from
 * per-article keyword columns would produce thin archives competing with each
 * other. Keep it small enough that each archive has at least three posts.
 *
 * A post's FIRST tag determines its permanent canonical article path, so
 * reordering an existing post's tags is an SEO migration, not a cosmetic edit.
 */
export const BLOG_TAGS = [
  // Primary (first-tag) categories carried over from the e-commerce CMS. A
  // legacy post's first tag IS its old category, which is what keeps its
  // canonical `/blog/categories/<cat>/article/<slug>` URL identical after the
  // import (ECW-9159). Never reorder these onto an imported post.
  'education',
  'announcements',
  // Topical secondaries.
  'ai-agents',
  'developer-tools',
  'tool-comparisons',
  'pricing',
  'enterprise',
  'dns',
  'domains',
  'domain-investing',
  'seo',
  'small-business',
  'icann',
] as const;

export type BlogTag = (typeof BLOG_TAGS)[number];

/**
 * Display labels for tags the default humanizer gets wrong — acronyms
 * (`llm` -> `LLM`), mixed case (`web3` -> `Web3`). Tags absent here fall back to
 * per-segment title case, which is correct for most ids.
 *
 * The `satisfies` clause is load-bearing: it rejects a label keyed to a tag
 * outside `BLOG_TAGS`, so the map cannot drift or outlive a removed tag. The
 * annotation keeps the exported type string-indexable, because `blogTagLabel`
 * receives raw URL segments. Keep `BLOG_TAGS` `as const` — widening it to
 * `string[]` collapses `BlogTag` to `string` and silently voids the guard.
 */
export const BLOG_TAG_LABELS: Readonly<Record<string, string>> = {
  'ai-agents': 'AI Agents',
  dns: 'DNS',
  seo: 'SEO',
  icann: 'ICANN',
} satisfies Partial<Record<BlogTag, string>>;
