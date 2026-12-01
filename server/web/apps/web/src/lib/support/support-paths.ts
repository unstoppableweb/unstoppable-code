import type { SupportArticle } from '@/lib/support/support-schema';

export const SUPPORT_INDEX_PATH = '/support';

export function supportCategoryPath(category: string): string {
  return `${SUPPORT_INDEX_PATH}/${category}`;
}

export function supportArticlePath(
  article: Pick<SupportArticle, 'category' | 'slug'>,
): string {
  return `${supportCategoryPath(article.category)}/${article.slug}`;
}
