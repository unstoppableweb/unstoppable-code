import { SUPPORT_ARTICLES } from '@/content/support/generated/articles';
import {
  SUPPORT_INDEX_PATH,
  supportArticlePath,
  supportCategoryPath,
} from '@/lib/support/support-paths';
import type { SupportArticle } from '@/lib/support/support-schema';

function byTitle(left: SupportArticle, right: SupportArticle): number {
  return (
    left.title.localeCompare(right.title) || left.slug.localeCompare(right.slug)
  );
}

export function publishedSupportArticles(
  articles: readonly SupportArticle[] = SUPPORT_ARTICLES,
): SupportArticle[] {
  return articles.filter((article) => article.draft !== true).sort(byTitle);
}

export function findPublishedSupportArticle(
  category: string,
  slug: string,
  articles: readonly SupportArticle[] = SUPPORT_ARTICLES,
): SupportArticle | undefined {
  return publishedSupportArticles(articles).find(
    (article) => article.category === category && article.slug === slug,
  );
}

/**
 * The published article with `slug` in any category. Slugs are unique across
 * the silo, so this finds an article whose category changed.
 */
export function findPublishedSupportArticleBySlug(
  slug: string,
  articles: readonly SupportArticle[] = SUPPORT_ARTICLES,
): SupportArticle | undefined {
  return publishedSupportArticles(articles).find(
    (article) => article.slug === slug,
  );
}

export function publishedSupportArticlesByCategory(
  category: string,
  articles: readonly SupportArticle[] = SUPPORT_ARTICLES,
): SupportArticle[] {
  return publishedSupportArticles(articles).filter(
    (article) => article.category === category,
  );
}

export function publishedSupportCategories(
  articles: readonly SupportArticle[] = SUPPORT_ARTICLES,
): string[] {
  return [
    ...new Set(
      publishedSupportArticles(articles).map(({ category }) => category),
    ),
  ].sort();
}

/** How much a query term counts where it appears; the body counts least. */
const SEARCH_FIELD_WEIGHTS = { title: 8, keywords: 4, description: 2 };

/**
 * Articles that contain every query term, best match first: a term in the
 * title outranks one in the keywords, then the description, then only the
 * body, so a focused article comes before a long one that mentions the term
 * in passing. Terms match as substrings, as the search always has. Ties keep
 * title order: `publishedSupportArticles` sorts by title, and the sort below
 * is stable.
 */
export function searchSupportArticles(
  query: string,
  articles: readonly SupportArticle[] = SUPPORT_ARTICLES,
): SupportArticle[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];

  const matches: { article: SupportArticle; score: number }[] = [];
  for (const article of publishedSupportArticles(articles)) {
    const title = article.title.toLocaleLowerCase();
    const keywords = (article.keywords ?? []).join('\n').toLocaleLowerCase();
    const description = article.description.toLocaleLowerCase();
    const searchable = [title, description, keywords, article.body]
      .join('\n')
      .toLocaleLowerCase();
    if (!terms.every((term) => searchable.includes(term))) continue;
    const score = terms.reduce(
      (total, term) =>
        total +
        (title.includes(term) ? SEARCH_FIELD_WEIGHTS.title : 0) +
        (keywords.includes(term) ? SEARCH_FIELD_WEIGHTS.keywords : 0) +
        (description.includes(term) ? SEARCH_FIELD_WEIGHTS.description : 0),
      0,
    );
    matches.push({ article, score });
  }
  return matches
    .sort((left, right) => right.score - left.score)
    .map(({ article }) => article);
}

export function supportSitemapPaths(
  articles: readonly SupportArticle[] = SUPPORT_ARTICLES,
): string[] {
  const published = publishedSupportArticles(articles);
  if (published.length === 0) return [];
  return [
    SUPPORT_INDEX_PATH,
    ...publishedSupportCategories(published).map(supportCategoryPath),
    ...published.map(supportArticlePath),
  ];
}
