'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useFirstScreen,
  useFirstScreenRequest,
} from '@/components/first-screen/first-screen';
import type { FirstScreenRead } from '@/lib/first-screen/first-screen-payload';

export interface RemoteControlCatalogPage<T> {
  items: T[];
  nextCursor: string | null;
  unavailable?: boolean;
}

export type RemoteControlCatalogFetcher<T> = (
  cursor: string | null,
  signal: AbortSignal | undefined,
  query: string | undefined,
) => Promise<RemoteControlCatalogPage<T> | null>;

export interface RemoteControlCatalogFirstScreen<T> {
  readonly path: string;
  readonly pageOf: (
    read: FirstScreenRead,
  ) => RemoteControlCatalogPage<T> | null | undefined;
}

export interface RemoteControlCatalog<T> {
  items: T[];
  failed: boolean;
  unavailable: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  loadMore: () => void;
  retry: () => void;
}

const NO_ITEMS: never[] = [];

export function mergeById<T>(
  previous: readonly T[],
  next: readonly T[],
  idOf: (item: T) => string,
): T[] {
  const seen = new Set(next.map(idOf));
  return [...previous.filter((item) => !seen.has(idOf(item))), ...next];
}

export function useRemoteControlCatalog<T>({
  enabled,
  query,
  fetchPage,
  idOf,
  firstScreen,
}: {
  enabled: boolean;
  query?: string;
  fetchPage: RemoteControlCatalogFetcher<T>;
  idOf: (item: T) => string;
  firstScreen?: RemoteControlCatalogFirstScreen<T>;
}): RemoteControlCatalog<T> {
  const normalizedQuery = query?.trim() || undefined;
  const scope = useFirstScreen();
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
  const firstScreenAnswered = useRef(firstScreenPage !== undefined);
  const firstScreenRequest = useFirstScreenRequest();
  const [firstScreenRead] = useState(firstScreen);
  const firstPagePending = enabled && settledFirstPageScope !== firstPageScope;
  const authorityPending =
    enabled && settledFirstPageScope?.fetchPage !== fetchPage;
  const loadingMore = firstPagePending || loadingMoreScope === firstPageScope;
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
