'use client';

import { useEffect, useRef, type JSX, type RefObject } from 'react';
import { Button } from '../primitives/Button';
import { LoadingSpinner } from '../primitives/LoadingSpinner';
import { ErrorBanner } from '../primitives/StatusBlocks';

/**
 * Paging for a host whose listing arrives in pages. The host owns the cursor,
 * the request and the rows it has so far; the picker only asks for more.
 */
export interface GitHubRepositoryPickerPaging {
  /** A further page can be requested. Offered even when no row matches yet. */
  readonly hasMore: boolean;
  /**
   * A requested page is in flight. Must be true for the whole request: the
   * picker keeps the rows it has, disables a second request, and restores
   * keyboard focus once the request settles.
   */
  readonly loadingMore: boolean;
  /** Why the last request for a page failed. The button becomes Try again. */
  readonly error?: string;
  readonly onLoadMore: () => void;
}

/**
 * Keeps keyboard focus from being lost when a page the user asked for settles.
 *
 * Load more stays mounted while more pages remain, so focus stays on it. When
 * the last page removes it, focus would drop to the document; this continues at
 * the first row the page added, else the row before it, else the search field.
 * Focus the user already moved elsewhere is never taken, and a request the host
 * never reflects as `loadingMore` cannot move focus later.
 */
export function useLoadMoreFocus<T extends HTMLElement>(
  searchRef: RefObject<HTMLInputElement | null>,
  loadingMore: boolean,
  rowCount: number,
): {
  readonly rowRefs: RefObject<(T | null)[]>;
  readonly beginLoad: (from: number) => void;
} {
  const rowRefs = useRef<(T | null)[]>([]);
  // The page this component asked for: where its rows start, and whether the
  // host has shown it in flight yet.
  const pendingLoad = useRef<{ from: number; started: boolean } | null>(null);

  useEffect(() => {
    const pending = pendingLoad.current;
    if (pending === null) return;
    if (loadingMore) {
      pending.started = true;
      return;
    }
    if (!pending.started) return;
    pendingLoad.current = null;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    const rows = rowRefs.current;
    const target =
      rows[pending.from] ?? rows[pending.from - 1] ?? searchRef.current;
    target?.focus();
  }, [loadingMore, rowCount, searchRef]);

  const beginLoad = (from: number): void => {
    pendingLoad.current = { from, started: false };
  };

  return { rowRefs, beginLoad };
}

interface PagingFooterProps {
  readonly sheet?: boolean;
  readonly paging: GitHubRepositoryPickerPaging;
  readonly testId: string | undefined;
  readonly onLoadMore: () => void;
}

/**
 * Pinned to the bottom of the scrolling list, so a long page never scrolls the
 * way to the next one out of reach.
 */
export function PagingFooter({
  sheet = false,
  paging,
  testId,
  onLoadMore,
}: PagingFooterProps): JSX.Element {
  const { loadingMore, error } = paging;
  let label = 'Load more';
  if (error) label = 'Try again';
  return (
    <div
      className={
        sheet
          ? 'sticky bottom-0 flex items-center justify-center gap-3 bg-card pt-3 pb-2'
          : 'sticky bottom-0 flex items-center justify-between gap-3 border-t bg-base px-3 py-2'
      }
    >
      {error ? (
        <ErrorBanner
          errorSource="paging-footer"
          className="min-w-0 flex-1"
          error={error}
        />
      ) : sheet ? null : (
        <span aria-hidden="true" />
      )}
      <Button
        type="button"
        variant="secondary"
        size="compact"
        data-testid={testId ? `${testId}-load-more` : undefined}
        aria-disabled={loadingMore || undefined}
        aria-busy={loadingMore || undefined}
        onClick={onLoadMore}
      >
        {loadingMore ? (
          <>
            <LoadingSpinner decorative />
            Loading more
          </>
        ) : (
          label
        )}
      </Button>
    </div>
  );
}
