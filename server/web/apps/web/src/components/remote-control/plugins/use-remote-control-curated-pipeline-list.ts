'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  filterCuratedPipelines,
  sameCuratedPipelineFilters,
} from '@canopy/ui-shared/lib';
import {
  isCuratedPipelineListResponse,
  type CuratedPipelineSummary,
  type CuratedPipelineListQuery,
  type CuratedPipelineListResponse,
} from '@canopy/protocol/pipeline-catalog';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import {
  takeFirstScreen,
  useFirstScreen,
} from '@/components/first-screen/first-screen';
import { CURATED_PIPELINES_PATH } from '@/lib/first-screen/first-screen-paths';
import type { FirstScreenRead } from '@/lib/first-screen/first-screen-payload';

/** Backend-relative — see `lib/backend-api/base.ts`. */
const BASE = CURATED_PIPELINES_PATH;
const INITIAL_QUERY: CuratedPipelineListQuery = { limit: 25 };
const NO_ROWS: CuratedPipelineSummary[] = [];

/** What a visitor without an account sees when they open a template. */
export const CURATED_PIPELINE_SIGN_IN_PROMPT = {
  title: 'Sign in to open this workflow',
  body: 'Viewing and adding curated workflows needs an account.',
} as const;

export function curatedPipelineListUrl(
  query: CuratedPipelineListQuery,
): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query))
    if (value !== undefined && value !== '') params.set(key, String(value));
  return `${BASE}?${params.toString()}`;
}
export async function fetchCuratedPipelinePage(
  query: CuratedPipelineListQuery,
  signal?: AbortSignal,
  firstScreen?: PromiseLike<FirstScreenRead | undefined>,
): Promise<CuratedPipelineListResponse> {
  const served = await firstScreen;
  if (served !== undefined)
    return curatedPipelinePageOf(served.status, served.body);
  const response = await fetchBackendUrl(curatedPipelineListUrl(query), {
    signal,
  });
  return curatedPipelinePageOf(
    response.status,
    response.ok ? await response.json() : null,
  );
}

function curatedPipelinePageOf(
  status: number,
  body: unknown,
): CuratedPipelineListResponse {
  if (status < 200 || status >= 300)
    throw new Error('Could not load curated workflows');
  if (!isCuratedPipelineListResponse(body))
    throw new Error('Unexpected workflow catalog response');
  return body;
}

/** The first page as the server read it, or its error, for the first render. */
function firstScreenPipelinePage(
  read: FirstScreenRead | undefined,
):
  | { readonly page: CuratedPipelineListResponse }
  | { readonly error: string }
  | null {
  if (read === undefined) return null;
  try {
    return { page: curatedPipelinePageOf(read.status, read.body) };
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? error.message
          : 'Could not load curated workflows',
    };
  }
}

/** The curated catalog's list half: its rows, query and paging. */
export interface RemoteControlCuratedPipelineList {
  rows: CuratedPipelineSummary[];
  query: CuratedPipelineListQuery;
  onQueryChange: (query: CuratedPipelineListQuery) => void;
  loading: boolean;
  error: string | null;
  nextCursor: string | null;
  onRefresh: () => void;
  onLoadMore: () => void;
}

export interface RemoteControlCuratedPipelineListOptions {
  /**
   * The server-loaded first page, for a visitor with no account (CAN-2989).
   * When set the list issues no request at all — the list endpoint is
   * account-scoped — so an empty seed is rendered as empty, never refetched.
   */
  seed?: CuratedPipelineListResponse;
  /** Off while nothing on screen lists templates: no request, no rows. */
  enabled?: boolean;
  /**
   * A host search box's text, such as Browse's one box for every section.
   * It replaces the query's text and reads again from the first page, so a
   * template past the pages loaded so far is still found.
   */
  search?: string;
}

/**
 * Reads the curated pipeline catalog for the Pipelines home's templates and
 * for Marketplace's Browse list. Discovery is server-backed and does not
 * depend on a live desktop inventory.
 */
export function useRemoteControlCuratedPipelineList({
  seed,
  enabled = true,
  search,
}: RemoteControlCuratedPipelineListOptions = {}): RemoteControlCuratedPipelineList {
  const seeded = seed !== undefined;
  const firstScreen = useFirstScreen();
  const initialSearch = search?.trim() || undefined;
  const [initial] = useState(() =>
    seeded || !enabled || initialSearch !== undefined
      ? null
      : firstScreenPipelinePage(
          firstScreen?.peek(curatedPipelineListUrl(INITIAL_QUERY)),
        ),
  );
  // The first page the server read answers the mount-time query.
  const firstScreenAnswered = useRef(initial !== null);
  // The scope the mount-time query may still be answered from, when the page
  // it needs is on its way.
  const pendingFirstScreen = useRef(initial === null ? firstScreen : null);
  const [query, setQuery] = useState<CuratedPipelineListQuery>(() =>
    initialSearch === undefined
      ? INITIAL_QUERY
      : { ...INITIAL_QUERY, q: initialSearch },
  );
  // The search box's text as typed. The request query keeps the trimmed
  // text, so a space mid-word neither refetches nor gets dropped.
  const [searchText, setSearchText] = useState<string | undefined>(search);
  // The host search text the query last took.
  const [appliedSearch, setAppliedSearch] = useState(search);
  const [fetchedRows, setRows] = useState<CuratedPipelineSummary[]>(() =>
    initial !== null && 'page' in initial ? initial.page.data : [],
  );
  const [nextCursor, setNextCursor] = useState<string | null>(
    initial !== null && 'page' in initial ? initial.page.nextCursor : null,
  );
  const [loading, setLoading] = useState(
    enabled && !seeded && initial === null,
  );
  // A seeded catalog narrows its one server page locally.
  const rows = useMemo(
    () => (seed ? filterCuratedPipelines(seed.data, query) : fetchedRows),
    [seed, query, fetchedRows],
  );
  const [error, setError] = useState<string | null>(
    initial !== null && 'error' in initial ? initial.error : null,
  );
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (seeded || !enabled) return undefined;
    if (firstScreenAnswered.current) {
      firstScreenAnswered.current = false;
      return undefined;
    }
    const controller = new AbortController();
    // Reset loading while synchronizing the new server query.
    setLoading(true);
    setError(null);
    const pendingScope = pendingFirstScreen.current;
    pendingFirstScreen.current = null;
    void fetchCuratedPipelinePage(
      query,
      controller.signal,
      query === INITIAL_QUERY
        ? takeFirstScreen(pendingScope, curatedPipelineListUrl(query))
        : undefined,
    )
      .then((page) => {
        if (controller.signal.aborted) return;
        setRows((previous) =>
          query.cursor
            ? [
                ...previous,
                ...page.data.filter(
                  (row) => !previous.some((old) => old.key === row.key),
                ),
              ]
            : page.data,
        );
        setNextCursor(page.nextCursor);
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setError(
            error instanceof Error
              ? error.message
              : 'Could not load curated workflows',
          );
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [query, attempt, seeded, enabled]);
  const onQueryChange = (value: CuratedPipelineListQuery): void => {
    setSearchText(value.q);
    const next = {
      ...value,
      q: value.q?.trim() || undefined,
      cursor: undefined,
    };
    // An unchanged query keeps the pages already loaded.
    if (sameCuratedPipelineFilters(next, query)) return;
    setRows([]);
    setNextCursor(null);
    // The cleared rows are a pending read, not an empty catalog. A seeded
    // catalog filters locally and reads nothing.
    if (!seeded) setLoading(true);
    setQuery(next);
  };
  if (search !== appliedSearch) {
    setAppliedSearch(search);
    onQueryChange({ ...query, q: search });
  }
  return {
    rows: enabled ? rows : NO_ROWS,
    query: { ...query, q: searchText },
    onQueryChange,
    loading: enabled && loading,
    error,
    nextCursor: enabled ? nextCursor : null,
    onRefresh: () => {
      setQuery((previous) => ({ ...previous, cursor: undefined }));
      setAttempt((value) => value + 1);
    },
    onLoadMore: () => {
      if (nextCursor && !loading)
        setQuery((previous) => ({ ...previous, cursor: nextCursor }));
    },
  };
}
