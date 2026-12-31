import { ControlButton } from '@canopy/ui-shared/headless';
import { CloseIcon, SearchIcon } from '@canopy/ui-shared/icons/AppIcons';
import { Kbd } from '@canopy/ui-shared/primitives/Kbd';
import Link from 'next/link';
import type { JSX } from 'react';
import { ContentSearchShortcut } from '@/components/support/content-search-shortcut';
import { SUPPORT_INDEX_PATH } from '@/lib/support/support-paths';
import styles from '@/components/support/content-search-form.module.css';

export interface ContentSearchFormProps {
  action: string;
  label: string;
  placeholder: string;
  query?: string;
  clearHref?: string;
  hiddenFields?: Readonly<Record<string, string>>;
  idPrefix: string;
}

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
  query?: string;
}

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
