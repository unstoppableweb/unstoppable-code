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

const BASE = CURATED_PIPELINES_PATH;
const INITIAL_QUERY: CuratedPipelineListQuery = { limit: 25 };
const NO_ROWS: CuratedPipelineSummary[] = [];

export const CURATED_PIPELINE_SIGN_IN_PROMPT = {
  title: 'Log in to open this workflow',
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
  seed?: CuratedPipelineListResponse;
  enabled?: boolean;
  search?: string;
}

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
  const firstScreenAnswered = useRef(initial !== null);
  const pendingFirstScreen = useRef(initial === null ? firstScreen : null);
  const [query, setQuery] = useState<CuratedPipelineListQuery>(() =>
    initialSearch === undefined
      ? INITIAL_QUERY
      : { ...INITIAL_QUERY, q: initialSearch },
  );
  const [searchText, setSearchText] = useState<string | undefined>(search);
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
    if (sameCuratedPipelineFilters(next, query)) return;
    setRows([]);
    setNextCursor(null);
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
