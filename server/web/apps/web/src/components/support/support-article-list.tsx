import Link from 'next/link';
import type { JSX } from 'react';
import { supportArticlePath } from '@/lib/support/support-paths';
import type { SupportArticle } from '@/lib/support/support-schema';
import styles from '@/components/support/support-pages.module.css';

export interface SupportArticleListProps {
  articles: readonly SupportArticle[];
  testId: string;
}

/** Title-and-summary rows linking to `/support/<category>/<slug>`. */
export function SupportArticleList({
  articles,
  testId,
}: SupportArticleListProps): JSX.Element {
  return (
    <ul
      className={styles.articleList}
      data-article-count={articles.length}
      data-testid={testId}
    >
      {articles.map((article) => (
        <li
          className={styles.articleListItem}
          key={`${article.category}/${article.slug}`}
        >
          <Link
            className={styles.articleLink}
            data-testid={`support-article-link-${article.category}-${article.slug}`}
            href={supportArticlePath(article)}
          >
            <span
              className={`${styles.articleLinkTitle ?? ''} text-m font-medium`}
            >
              {article.title}
            </span>
            <span className={`${styles.articleLinkDescription ?? ''} text-s`}>
              {article.description}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
