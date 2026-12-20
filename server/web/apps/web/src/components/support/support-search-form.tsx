import { ControlButton } from '@canopy/ui-shared/headless';
import { CloseIcon, SearchIcon } from '@canopy/ui-shared/icons/AppIcons';
import { Kbd } from '@canopy/ui-shared/primitives/Kbd';
import Link from 'next/link';
import type { JSX } from 'react';
import { ContentSearchShortcut } from '@/components/support/content-search-shortcut';
import { SUPPORT_INDEX_PATH } from '@/lib/support/support-paths';
import styles from '@/components/support/content-search-form.module.css';

export interface ContentSearchFormProps {
  /** The page the GET form submits to, which renders the results. */
  action: string;
  /** Accessible name of the field: `Search posts`. */
  label: string;
  placeholder: string;
  /** Current query, echoed back into the field on a results page. */
  query?: string;
  /** Where Clear goes; shown only while there is a query. */
  clearHref?: string;
  /** Filters kept across a new search, sent as hidden fields. */
  hiddenFields?: Readonly<Record<string, string>>;
  /** Prefix of the field id and the automation hooks: `blog-search`. */
  idPrefix: string;
}

/**
 * The search box of a Markdown silo's landing page (support, blog).
 *
 * A plain GET form to `action?q=…`: results are rendered on the server, so
 * search works without client JavaScript and every result page is a
 * shareable URL. The only script is the `/` shortcut that focuses the field.
 *
 * This file stays at this path because the `search-input` exemption in
 * `scripts/lib/legacy-fields.mjs` is keyed to it: a server GET form needs a
 * native field.
 */
export function ContentSearchForm({
  action,
  clearHref,
  hiddenFields = {},
  idPrefix,
  label,
  placeholder,
  query = '',
}: ContentSearchFormProps): JSX.Element {
  const inputId = `${idPrefix}-input`;
  return (
    <form
      action={action}
      className={styles.searchForm}
      data-testid={`${idPrefix}-form`}
      method="get"
      role="search"
    >
      <span aria-hidden className={styles.searchGlyph}>
        <SearchIcon size="xl" />
      </span>
      <label className="sr-only" htmlFor={inputId}>
        {label}
      </label>
      <input
        autoComplete="off"
        className={`${styles.searchInput ?? ''} text-m`}
        data-testid={inputId}
        defaultValue={query}
        enterKeyHint="search"
        id={inputId}
        name="q"
        placeholder={placeholder}
        type="search"
      />
      {Object.entries(hiddenFields).map(([name, value]) => (
        <input key={name} name={name} type="hidden" value={value} />
      ))}
      {query !== '' && clearHref !== undefined ? (
        <Link
          aria-label="Clear search"
          className={styles.clearLink}
          data-testid={`${idPrefix}-clear`}
          href={clearHref}
        >
          <CloseIcon size="md" />
        </Link>
      ) : (
        <span aria-hidden className={styles.shortcutCap}>
          <Kbd shortcut="/" />
        </span>
      )}
      <ControlButton
        presentation="support-search"
        data-testid={`${idPrefix}-submit`}
        type="submit"
      >
        Search
      </ControlButton>
      <ContentSearchShortcut inputId={inputId} />
    </form>
  );
}

export interface SupportSearchFormProps {
  /** Current query, echoed back into the field on a results page. */
  query?: string;
}

/** Help-center search box: `/support?q=…`. */
export function SupportSearchForm({
  query = '',
}: SupportSearchFormProps): JSX.Element {
  return (
    <ContentSearchForm
      action={SUPPORT_INDEX_PATH}
      clearHref={SUPPORT_INDEX_PATH}
      idPrefix="support-search"
      label="Search support articles"
      placeholder="Search articles"
      query={query}
    />
  );
}
