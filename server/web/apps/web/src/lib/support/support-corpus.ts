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

export function searchSupportArticles(
  query: string,
  articles: readonly SupportArticle[] = SUPPORT_ARTICLES,
): SupportArticle[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];

  return publishedSupportArticles(articles).filter((article) => {
    const searchable = [
      article.title,
      article.description,
      article.body,
      ...(article.keywords ?? []),
    ]
      .join('\n')
      .toLocaleLowerCase();
    return terms.every((term) => searchable.includes(term));
  });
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
