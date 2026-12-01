'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useFirstScreen,
  useFirstScreenRequest,
} from '@/components/first-screen/first-screen';
import type { FirstScreenRead } from '@/lib/first-screen/first-screen-payload';

/** One page of a cloud catalog the portal Marketplace lists. */
export interface RemoteControlCatalogPage<T> {
  items: T[];
  /** `null` when this was the last page. */
  nextCursor: string | null;
  /**
   * The route answered 404: the account cannot read this catalog (the portal
   * entitlement, or a rollout flag such as shared agents). That is an empty
   * catalog, not a failed read.
   */
  unavailable?: boolean;
}

/**
 * Reads one page, or resolves `null` when the read failed. Must be a stable
 * reference (a module-level function): the hook re-reads when it changes.
 */
export type RemoteControlCatalogFetcher<T> = (
  cursor: string | null,
  signal: AbortSignal | undefined,
  query: string | undefined,
) => Promise<RemoteControlCatalogPage<T> | null>;

/**
 * How a catalog's first page reads from the server-rendered first screen:
 * the path its unsearched first page is requested at, and the page a read of
 * it stands for (`undefined` when that takes further pages).
 */
export interface RemoteControlCatalogFirstScreen<T> {
  readonly path: string;
  readonly pageOf: (
    read: FirstScreenRead,
  ) => RemoteControlCatalogPage<T> | null | undefined;
}

/** One catalog's rows and paging state. */
export interface RemoteControlCatalog<T> {
  items: T[];
  /** A page failed to load; whatever did load is still served. */
  failed: boolean;
  /** The route answered that this account cannot read the catalog. */
  unavailable: boolean;
  hasMore: boolean;
  /** The first page or a later page is in flight. */
  loadingMore: boolean;
  loadMore: () => void;
  retry: () => void;
}

/** Stable empty list for a disabled catalog, whatever its row type. */
const NO_ITEMS: never[] = [];

export function mergeById<T>(
  previous: readonly T[],
  next: readonly T[],
  idOf: (item: T) => string,
): T[] {
  const seen = new Set(next.map(idOf));
  return [...previous.filter((item) => !seen.has(idOf(item))), ...next];
}

/**
 * One cloud catalog behind the portal Marketplace: its first page, further
 * pages on demand, and a retry. Every catalog loads on its own, so a slow or
 * failed read never holds back or empties another kind.
 */
export function useRemoteControlCatalog<T>({
  enabled,
  query,
  fetchPage,
  idOf,
  firstScreen,
}: {
  enabled: boolean;
  /** Passed to the route as its search term; omit for an unsearchable list. */
  query?: string;
  fetchPage: RemoteControlCatalogFetcher<T>;
  idOf: (item: T) => string;
  /** Lets the first page come from the server-rendered first screen. */
  firstScreen?: RemoteControlCatalogFirstScreen<T>;
}): RemoteControlCatalog<T> {
  const normalizedQuery = query?.trim() || undefined;
  const scope = useFirstScreen();
  // The first page as the server read it: what the server HTML and hydration
  // render, in place of the mount-time read.
  const [firstScreenPage] = useState(
    (): RemoteControlCatalogPage<T> | null | undefined => {
      if (
        !enabled ||
        normalizedQuery !== undefined ||
        firstScreen === undefined
      )
        return undefined;
      const read = scope?.peek(firstScreen.path);
      return read === undefined ? undefined : firstScreen.pageOf(read);
    },
  );
  const [items, setItems] = useState<T[]>(
    () => firstScreenPage?.items ?? NO_ITEMS,
  );
  const [cursor, setCursor] = useState<string | null>(
    firstScreenPage?.nextCursor ?? null,
  );
  const [failed, setFailed] = useState(firstScreenPage === null);
  const [unavailable, setUnavailable] = useState(
    firstScreenPage?.unavailable === true,
  );
  const [attempt, setAttempt] = useState(0);
  const firstPageScope = useMemo(
    () => ({ attempt, enabled, normalizedQuery, fetchPage }),
    [attempt, enabled, normalizedQuery, fetchPage],
  );
  const [loadingMoreScope, setLoadingMoreScope] = useState<object | null>(null);
  const [settledFirstPageScope, setSettledFirstPageScope] = useState<
    typeof firstPageScope | null
  >(() => (firstScreenPage === undefined ? null : firstPageScope));
  // The page the first screen answered needs no read of its own.
  const firstScreenAnswered = useRef(firstScreenPage !== undefined);
  // The mount-time read, answered from the first screen at most once (the
  // reads it needs may be on their way). Every later read, a Retry included,
  // asks the network.
  const firstScreenRequest = useFirstScreenRequest();
  // Only the mount-time read uses it, so the one it mounted with.
  const [firstScreenRead] = useState(firstScreen);
  const firstPagePending = enabled && settledFirstPageScope !== firstPageScope;
  const authorityPending =
    enabled && settledFirstPageScope?.fetchPage !== fetchPage;
  const loadingMore = firstPagePending || loadingMoreScope === firstPageScope;
  // A page request belongs to the first-page read that was current when it
  // started; a retry, a new query or an unmount retires it.
  const generation = useRef(0);

  useEffect(() => {
    if (!enabled) return undefined;
    if (firstScreenAnswered.current) {
      firstScreenAnswered.current = false;
      firstScreenRequest.retire();
      return undefined;
    }
    const controller = new AbortController();
    const current = ++generation.current;
    const read = (): ReturnType<typeof fetchPage> =>
      fetchPage(null, controller.signal, normalizedQuery);
    let firstPage: ReturnType<typeof fetchPage>;
    if (firstScreenRead !== undefined && normalizedQuery === undefined) {
      firstPage = firstScreenRequest
        .take(firstScreenRead.path)
        .then((served) => {
          const page =
            served === undefined ? undefined : firstScreenRead.pageOf(served);
          return page === undefined ? read() : page;
        });
    } else {
      firstScreenRequest.retire();
      firstPage = read();
    }
    void firstPage.then((page) => {
      if (controller.signal.aborted || current !== generation.current) return;
      setSettledFirstPageScope(firstPageScope);
      setItems(page?.items ?? NO_ITEMS);
      setCursor(page?.nextCursor ?? null);
      setFailed(page === null);
      setUnavailable(page?.unavailable === true);
    });
    return (): void => {
      controller.abort();
      generation.current += 1;
    };
  }, [
    enabled,
    fetchPage,
    firstPageScope,
    firstScreenRead,
    firstScreenRequest,
    normalizedQuery,
  ]);

  const loadMore = useCallback((): void => {
    if (!enabled || loadingMore || cursor === null) return;
    const current = generation.current;
    setLoadingMoreScope(firstPageScope);
    void fetchPage(cursor, undefined, normalizedQuery)
      .then((page) => {
        if (current !== generation.current) return;
        if (page === null) {
          // The rows and the cursor stay, so the next attempt resumes here.
          setFailed(true);
          return;
        }
        setItems((previous) => mergeById(previous, page.items, idOf));
        setCursor(page.nextCursor);
      })
      .finally(() => {
        if (current === generation.current) setLoadingMoreScope(null);
      });
  }, [
    cursor,
    enabled,
    fetchPage,
    firstPageScope,
    idOf,
    loadingMore,
    normalizedQuery,
  ]);

  const retry = useCallback((): void => {
    setFailed(false);
    setAttempt((value) => value + 1);
  }, []);

  return useMemo(
    () => ({
      items: enabled && !authorityPending ? items : NO_ITEMS,
      failed: enabled && failed,
      unavailable: enabled && unavailable,
      hasMore: enabled && cursor !== null,
      loadingMore,
      loadMore,
      retry,
    }),
    [
      authorityPending,
      cursor,
      enabled,
      failed,
      items,
      loadMore,
      loadingMore,
      retry,
      unavailable,
    ],
  );
}
