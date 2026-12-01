import Link from 'next/link';
import type { JSX } from 'react';
import { supportCategoryPath } from '@/lib/support/support-paths';
import type { SupportCategoryTile } from '@/lib/support/support-presentation';
import styles from '@/components/support/support-pages.module.css';

export interface SupportCategoryGridProps {
  categories: readonly SupportCategoryTile[];
}

/** Category browsing cards on the help-center landing page. */
export function SupportCategoryGrid({
  categories,
}: SupportCategoryGridProps): JSX.Element {
  return (
    <ul className={styles.categoryGrid} data-testid="support-category-grid">
      {categories.map(({ articleCount, category, id }) => (
        <li key={id}>
          <Link
            className={styles.categoryCard}
            data-testid={`support-category-card-${id}`}
            href={supportCategoryPath(id)}
          >
            <h3 className={`${styles.categoryTitle ?? ''} text-m font-medium`}>
              {category.title}
            </h3>
            <p className={`${styles.categoryDescription ?? ''} text-s`}>
              {category.description}
            </p>
            <span className={`${styles.categoryCount ?? ''} text-xs`}>
              {`${articleCount} ${articleCount === 1 ? 'article' : 'articles'}`}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
