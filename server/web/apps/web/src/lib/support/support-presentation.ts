import {
  SUPPORT_CATEGORIES,
  SUPPORT_START_HERE,
  type SupportCategory,
} from '@/content/support/categories';
import {
  publishedSupportArticles,
  publishedSupportArticlesByCategory,
  publishedSupportCategories,
} from '@/lib/support/support-corpus';
import { resolveSupportCategory } from '@/lib/support/support-registry';
import type { SupportArticle } from '@/lib/support/support-schema';

export interface SupportCategoryTile {
  id: string;
  category: SupportCategory;
  articleCount: number;
}

/** Longest query the landing page will search for or echo back. */
export const SUPPORT_SEARCH_QUERY_MAX_LENGTH = 200;

/**
 * Normalizes the `?q=` search parameter: first value wins for repeated keys,
 * whitespace is trimmed, and oversized input is truncated rather than searched.
 */
export function normalizeSupportSearchQuery(
  value: string | readonly string[] | undefined,
): string {
  const raw = typeof value === 'string' ? value : (value?.[0] ?? '');
  return raw.trim().slice(0, SUPPORT_SEARCH_QUERY_MAX_LENGTH).trim();
}

/**
 * Landing-page category tiles for every category with a published article,
 * in the registry's `order`.
 *
 * The generator rejects articles in unregistered categories, so the
 * unresolved branch only guards a registry typo from taking the page down.
 */
export function supportCategoryTiles(
  articles?: readonly SupportArticle[],
  categories: Readonly<Record<string, SupportCategory>> = SUPPORT_CATEGORIES,
): SupportCategoryTile[] {
  const published = publishedSupportArticles(articles);
  return publishedSupportCategories(published)
    .flatMap((id) => {
      const category = resolveSupportCategory(id, categories);
      return category === undefined
        ? []
        : [
            {
              articleCount: publishedSupportArticlesByCategory(id, published)
                .length,
              category,
              id,
            },
          ];
    })
    .sort(
      (left, right) =>
        left.category.order - right.category.order ||
        left.id.localeCompare(right.id),
    );
}

/**
 * The "Start here" articles, in the registry's reading order. A slug that is
 * not published is skipped here; the generator fails the build on one.
 */
export function supportStartHereArticles(
  articles?: readonly SupportArticle[],
  slugs: readonly string[] = SUPPORT_START_HERE,
): SupportArticle[] {
  const published = publishedSupportArticles(articles);
  return slugs.flatMap((slug) => {
    const article = published.find((candidate) => candidate.slug === slug);
    return article === undefined ? [] : [article];
  });
}
