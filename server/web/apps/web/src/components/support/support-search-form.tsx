import { ControlButton } from '@canopy/ui-shared/headless';
import type { JSX } from 'react';
import { SUPPORT_INDEX_PATH } from '@/lib/support/support-paths';
import styles from '@/components/support/support-pages.module.css';

export interface SupportSearchFormProps {
  /** Current query, echoed back into the field on a results page. */
  query?: string;
}

/**
 * Help-center search box.
 *
 * A plain GET form to `/support?q=…`: results are rendered on the server, so
 * search works without client JavaScript and every result page is a shareable
 * URL.
 */
export function SupportSearchForm({
  query = '',
}: SupportSearchFormProps): JSX.Element {
  return (
    <form
      action={SUPPORT_INDEX_PATH}
      className={styles.searchForm}
      data-testid="support-search-form"
      method="get"
      role="search"
    >
      <label className="sr-only" htmlFor="support-search-input">
        Search support articles
      </label>
      <input
        autoComplete="off"
        className={`${styles.searchInput ?? ''} text-m`}
        data-testid="support-search-input"
        defaultValue={query}
        enterKeyHint="search"
        id="support-search-input"
        name="q"
        placeholder="Search articles"
        type="search"
      />
      <ControlButton
        presentation="support-search"
        data-testid="support-search-submit"
        type="submit"
      >
        Search
      </ControlButton>
    </form>
  );
}
