'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { SettingsFailure } from '../../errors';

export interface PagedListPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export type PagedListState<T> =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly failure: SettingsFailure }
  | {
      readonly status: 'ready';
      readonly items: readonly T[];
      readonly nextCursor: string | null;
      readonly loadingMore: boolean;
      /** A failed next page; the loaded rows stay. */
      readonly moreFailure: SettingsFailure | null;
    };

export interface PagedList<T> {
  readonly state: PagedListState<T>;
  readonly loadMore: () => void;
  readonly retry: () => void;
  /**
   * Re-reads the first page in the background and merges it into a ready
   * list. Stable across renders.
   */
  readonly refresh: () => void;
}

/**
 * A cursor-paged list that restarts whenever `key` changes. Later pages
 * append, de-duplicated by `idOf`, and a response for an older key or
 * attempt is dropped.
 *
 * `refresh` re-reads the first page of a ready list without a loading state:
 * rows it returns replace their loaded copies by id, and new rows at its head
 * are prepended. A failed refresh changes nothing. Known limits: a row deleted
 * elsewhere stays until the list reloads, since the first page can't prove a
 * row is gone; if more than a page of rows was added since the last read, the
 * rows between the fresh page and the loaded ones are missing until reload;
 * and a row older than the first page is never updated.
 */
export function usePagedList<T>(
  key: string,
  load: (cursor: string | null) => Promise<PagedListPage<T>>,
  idOf: (item: T) => string,
  toFailure: (error: unknown) => SettingsFailure,
): PagedList<T> {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<PagedListState<T>>({ status: 'loading' });
  const generation = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const toFailureRef = useRef(toFailure);
  toFailureRef.current = toFailure;
  const idOfRef = useRef(idOf);
  idOfRef.current = idOf;
  const stateRef = useRef(state);
  stateRef.current = state;
  const inFlight = useRef(false);
  const refreshing = useRef(false);

  useEffect(() => {
    generation.current += 1;
    inFlight.current = false;
    refreshing.current = false;
    const current = generation.current;
    setState({ status: 'loading' });
    loadRef.current(null).then(
      (page) => {
        if (generation.current !== current) return;
        setState({
          status: 'ready',
          items: page.items,
          nextCursor: page.nextCursor,
          loadingMore: false,
          moreFailure: null,
        });
      },
      (error: unknown) => {
        if (generation.current !== current) return;
        setState({ status: 'error', failure: toFailureRef.current(error) });
      },
    );
  }, [key, attempt]);

  const loadMore = useCallback((): void => {
    const previous = stateRef.current;
    if (
      previous.status !== 'ready' ||
      previous.nextCursor === null ||
      inFlight.current
    )
      return;
    inFlight.current = true;
    const current = generation.current;
    // Functional, so a refresh merge queued before this render isn't lost.
    setState((latest) =>
      latest.status === 'ready'
        ? { ...latest, loadingMore: true, moreFailure: null }
        : latest,
    );
    loadRef.current(previous.nextCursor).then(
      (page) => {
        if (generation.current !== current) return;
        inFlight.current = false;
        setState((latest) => {
          if (latest.status !== 'ready') return latest;
          const seen = new Set(latest.items.map(idOfRef.current));
          return {
            status: 'ready',
            items: [
              ...latest.items,
              ...page.items.filter((item) => !seen.has(idOfRef.current(item))),
            ],
            nextCursor: page.nextCursor,
            loadingMore: false,
            moreFailure: null,
          };
        });
      },
      (error: unknown) => {
        if (generation.current !== current) return;
        inFlight.current = false;
        const failure = toFailureRef.current(error);
        setState((latest) =>
          latest.status === 'ready'
            ? { ...latest, loadingMore: false, moreFailure: failure }
            : latest,
        );
      },
    );
  }, []);

  const retry = useCallback((): void => {
    const previous = stateRef.current;
    // A failed next page retries in place; a failed first page reloads.
    if (previous.status === 'ready' && previous.moreFailure !== null)
      loadMore();
    else setAttempt((value) => value + 1);
  }, [loadMore]);

  const refresh = useCallback((): void => {
    if (stateRef.current.status !== 'ready' || refreshing.current) return;
    refreshing.current = true;
    const current = generation.current;
    loadRef.current(null).then(
      (page) => {
        // A newer key or attempt already reset the guard, and a newer
        // refresh may hold it.
        if (generation.current !== current) return;
        refreshing.current = false;
        setState((latest) =>
          latest.status === 'ready'
            ? {
                ...latest,
                items: mergeFirstPage(
                  latest.items,
                  page.items,
                  idOfRef.current,
                ),
              }
            : latest,
        );
      },
      () => {
        if (generation.current !== current) return;
        refreshing.current = false;
      },
    );
  }, []);

  return { state, loadMore, retry, refresh };
}

/**
 * Merges a re-read first page into loaded rows: fresh rows replace their
 * loaded copies, and only the leading run of unseen rows is prepended. An
 * unseen row after a known one is an older row that moved onto the first
 * page; the next page delivers it in order. When no fresh row is known, the
 * whole page is new.
 */
function mergeFirstPage<T>(
  loaded: readonly T[],
  fresh: readonly T[],
  idOf: (item: T) => string,
): T[] {
  const loadedIds = new Set(loaded.map(idOf));
  const freshById = new Map(fresh.map((item) => [idOf(item), item]));
  const firstKnown = fresh.findIndex((item) => loadedIds.has(idOf(item)));
  const added = firstKnown === -1 ? fresh : fresh.slice(0, firstKnown);
  return [...added, ...loaded.map((item) => freshById.get(idOf(item)) ?? item)];
}

/**
 * Calls `onVisible` when the returned element scrolls into view, so a list
 * loads its next page as the reader reaches its end, with no extra control.
 */
export function useLoadMoreSentinel(
  enabled: boolean,
  onVisible: () => void,
): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement | null>(null);
  const onVisibleRef = useRef(onVisible);
  onVisibleRef.current = onVisible;
  useEffect(() => {
    const element = ref.current;
    if (!enabled || element === null) return undefined;
    if (typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting))
          onVisibleRef.current();
      },
      { rootMargin: '400px 0px' },
    );
    observer.observe(element);
    return (): void => observer.disconnect();
  }, [enabled]);
  return ref;
}
