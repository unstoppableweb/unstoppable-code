import type { JSX } from 'react';
import { SupportArticleList } from '@/components/support/support-article-list';
import { SupportCategoryGrid } from '@/components/support/support-category-grid';
import { SupportContactCta } from '@/components/support/support-contact-cta';
import { SupportSearchForm } from '@/components/support/support-search-form';
import type { SupportCategoryTile } from '@/lib/support/support-presentation';
import type { SupportArticle } from '@/lib/support/support-schema';
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';
import styles from '@/components/support/support-pages.module.css';

export const SUPPORT_INDEX_TITLE = 'Support';
export const SUPPORT_INDEX_HEADING = 'How can we help?';
export const SUPPORT_INDEX_DESCRIPTION =
  'Guides and answers for getting the most out of your AI agents.';

export interface SupportHomeProps {
  categories: readonly SupportCategoryTile[];
  /** The brand's support inbox; null omits the contact call to action. */
  contactEmail: string | null;
  /** Trimmed search query; empty when the visitor is browsing. */
  query: string;
  /** Matches for `query`; ignored when `query` is empty. */
  results: readonly SupportArticle[];
  /** Articles a new reader should open first; shown only while browsing. */
  startHere: readonly SupportArticle[];
}

/**
 * `/support` landing page: search, a short start-here path, category
 * browsing, then contact.
 */
export function SupportHome({
  categories,
  contactEmail,
  query,
  results,
  startHere,
}: SupportHomeProps): JSX.Element {
  return (
    <div className={marketingStyles.pageHero} data-testid="support-index">
      <span className={marketingStyles.eyebrow}>{SUPPORT_INDEX_TITLE}</span>
      <h1 className={marketingStyles.heroHeading}>{SUPPORT_INDEX_HEADING}</h1>
      <p className={`${styles.lead ?? ''} text-m leading-relaxed`}>
        {SUPPORT_INDEX_DESCRIPTION}
      </p>
      <SupportSearchForm query={query} />
      {query !== '' && (
        <section
          aria-labelledby="support-search-results-heading"
          className={styles.section}
          data-testid="support-search-results"
        >
          <h2
            className={`${styles.sectionHeading ?? ''} text-lg font-medium`}
            id="support-search-results-heading"
          >
            {results.length === 0
              ? `No results for “${query}”`
              : `${results.length} ${results.length === 1 ? 'result' : 'results'} for “${query}”`}
          </h2>
          {results.length === 0 ? (
            <p
              className={`${styles.emptyState ?? ''} text-m`}
              data-testid="support-search-empty"
            >
              Try different words, or browse the topics below.
            </p>
          ) : (
            <SupportArticleList
              articles={results}
              testId="support-search-result-list"
            />
          )}
        </section>
      )}
      {query === '' && startHere.length > 0 && (
        <section
          aria-labelledby="support-start-here-heading"
          className={styles.section}
          data-testid="support-start-here"
        >
          <h2
            className={`${styles.sectionHeading ?? ''} text-lg font-medium`}
            id="support-start-here-heading"
          >
            Start here
          </h2>
          <SupportArticleList
            articles={startHere}
            testId="support-start-here-list"
          />
        </section>
      )}
      <section
        aria-labelledby="support-categories-heading"
        className={styles.section}
      >
        <h2
          className={`${styles.sectionHeading ?? ''} text-lg font-medium`}
          id="support-categories-heading"
        >
          Browse by topic
        </h2>
        <SupportCategoryGrid categories={categories} />
      </section>
      <SupportContactCta email={contactEmail} />
    </div>
  );
}
