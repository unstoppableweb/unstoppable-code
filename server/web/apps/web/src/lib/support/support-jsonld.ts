import type { ContentAuthor } from '@/content/authors';
import type { SupportCategory } from '@/content/support/categories';
import { buildMarkdownFaqJsonLd } from '@/lib/markdown-content/content-jsonld';
import {
  SUPPORT_INDEX_PATH,
  supportArticlePath,
  supportCategoryPath,
} from '@/lib/support/support-paths';
import type { SupportArticle } from '@/lib/support/support-schema';

function absoluteSupportUrl(path: string, origin: string): string {
  return new URL(path, origin).toString();
}

export function buildSupportArticleJsonLd(
  article: SupportArticle,
  author: ContentAuthor,
  /** The support silo's canonical origin; see `supportCanonicalOrigin`. */
  origin: string,
) {
  const canonical = absoluteSupportUrl(supportArticlePath(article), origin);
  return {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: article.title,
    description: article.description,
    datePublished: article.date,
    dateModified: article.updated ?? article.date,
    ...(article.keywords !== undefined && article.keywords.length > 0
      ? { keywords: [...article.keywords] }
      : {}),
    ...(article.heroImage !== undefined
      ? { image: absoluteSupportUrl(article.heroImage, origin) }
      : {}),
    mainEntityOfPage: canonical,
    url: canonical,
    author: {
      '@type': 'Person',
      name: author.name,
      jobTitle: author.title,
      ...(author.bio === undefined ? {} : { description: author.bio }),
      image: absoluteSupportUrl(author.avatar, origin),
      url: author.url,
      sameAs: [...author.sameAs],
    },
  };
}

export function buildSupportBreadcrumbJsonLd(
  article: SupportArticle,
  category: SupportCategory,
  /** The support silo's canonical origin; see `supportCanonicalOrigin`. */
  origin: string,
) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      {
        '@type': 'ListItem',
        position: 1,
        name: 'Support',
        item: absoluteSupportUrl(SUPPORT_INDEX_PATH, origin),
      },
      {
        '@type': 'ListItem',
        position: 2,
        name: category.title,
        item: absoluteSupportUrl(supportCategoryPath(article.category), origin),
      },
      {
        '@type': 'ListItem',
        position: 3,
        name: article.title,
        item: absoluteSupportUrl(supportArticlePath(article), origin),
      },
    ],
  };
}

export const buildSupportFaqJsonLd = buildMarkdownFaqJsonLd;
