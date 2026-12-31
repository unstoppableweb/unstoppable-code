import { useCallback, useEffect, useRef, useState } from 'react';
import type { SharedArtifactsClient } from '@canopy/app-core';
import type {
  AnySharedArtifact,
  SharedArtifact,
  SharedArtifactListParams,
} from '@canopy/protocol/canopy-core';
import {
  toSharedArtifactFailure,
  type SharedArtifactFailure,
} from './useSharedArtifact';

export type SharedArtifactListQuery = Pick<
  SharedArtifactListParams,
  'view' | 'organizationId'
>;

export interface SharedArtifactListState<
  T extends { readonly id: string } = SharedArtifact,
> {
  readonly status: 'unavailable' | 'loading' | 'ready' | 'failed';
  readonly artifacts: readonly T[];
  readonly nextCursor: string | null;
  readonly failure: SharedArtifactFailure | null;
  readonly loadingMore: boolean;
  readonly loadMoreFailure: SharedArtifactFailure | null;
}

export interface UseSharedArtifactListResult<
  T extends { readonly id: string } = SharedArtifact,
> {
  readonly state: SharedArtifactListState<T>;
  readonly loadMore: () => void;
  readonly retry: () => void;
}

const UNAVAILABLE: SharedArtifactListState<never> = {
  status: 'unavailable',
  artifacts: [],
  nextCursor: null,
  failure: null,
  loadingMore: false,
  loadMoreFailure: null,
};

const LOADING: SharedArtifactListState<never> = {
  ...UNAVAILABLE,
  status: 'loading',
};

type ListPage<T> = (
  client: SharedArtifactsClient,
  params: SharedArtifactListParams,
) => Promise<{
  readonly artifacts: readonly T[];
  readonly nextCursor: string | null;
}>;

const STATIC_PAGE: ListPage<SharedArtifact> = (client, params) =>
  client.list(params);

const ANY_PAGE: ListPage<AnySharedArtifact> = (client, params) =>
  client.live === undefined
    ? client.list(params)
    : client.live.list({ ...params, includeLive: true });

export function useSharedArtifactList(
  client: SharedArtifactsClient | null,
  query: SharedArtifactListQuery,
): UseSharedArtifactListResult {
  return usePagedArtifacts(client, query, STATIC_PAGE);
}

export function useAnySharedArtifactList(
  client: SharedArtifactsClient | null,
  query: SharedArtifactListQuery,
): UseSharedArtifactListResult<AnySharedArtifact> {
  return usePagedArtifacts(client, query, ANY_PAGE);
}

function usePagedArtifacts<T extends { readonly id: string }>(
  client: SharedArtifactsClient | null,
  query: SharedArtifactListQuery,
  page: ListPage<T>,
): UseSharedArtifactListResult<T> {
  const { view, organizationId } = query;
  const [state, setState] = useState<SharedArtifactListState<T>>(
    client === null ? UNAVAILABLE : LOADING,
  );
  const [attempt, setAttempt] = useState(0);
  const generationRef = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;

  const params = useCallback(
    (cursor?: string): SharedArtifactListParams => ({
      view,
      ...(organizationId === undefined ? {} : { organizationId }),
      ...(cursor === undefined ? {} : { cursor }),
    }),
    [organizationId, view],
  );

  useEffect(() => {
    generationRef.current += 1;
    const generation = generationRef.current;
    if (client === null) {
      setState(UNAVAILABLE);
      return undefined;
    }
    setState(LOADING);
    page(client, params()).then(
      (result) => {
        if (generation !== generationRef.current) return;
        setState({
          ...LOADING,
          status: 'ready',
          artifacts: result.artifacts,
          nextCursor: result.nextCursor,
        });
      },
      (error: unknown) => {
        if (generation !== generationRef.current) return;
        setState({
          ...LOADING,
          status: 'failed',
          failure: toSharedArtifactFailure(error),
        });
      },
    );
    return (): void => {
      generationRef.current += 1;
    };
  }, [attempt, client, page, params]);

  const loadMore = useCallback((): void => {
    const current = stateRef.current;
    if (
      client === null ||
      current.status !== 'ready' ||
      current.nextCursor === null ||
      current.loadingMore
    )
      return;
    const generation = generationRef.current;
    const pending: SharedArtifactListState<T> = {
      ...current,
      loadingMore: true,
      loadMoreFailure: null,
    };
    stateRef.current = pending;
    setState(pending);
    page(client, params(current.nextCursor)).then(
      (result) => {
        if (generation !== generationRef.current) return;
        setState((latest) => ({
          ...latest,
          artifacts: appendUniqueArtifacts(latest.artifacts, result.artifacts),
          nextCursor: result.nextCursor,
          loadingMore: false,
        }));
      },
      (error: unknown) => {
        if (generation !== generationRef.current) return;
        setState((latest) => ({
          ...latest,
          loadingMore: false,
          loadMoreFailure: toSharedArtifactFailure(error),
        }));
      },
    );
  }, [client, page, params]);

  const retry = useCallback((): void => setAttempt((value) => value + 1), []);

  return { state, loadMore, retry };
}

function appendUniqueArtifacts<T extends { readonly id: string }>(
  current: readonly T[],
  page: readonly T[],
): readonly T[] {
  const seen = new Set(current.map((artifact) => artifact.id));
  const added = page.filter((artifact) => {
    if (seen.has(artifact.id)) return false;
    seen.add(artifact.id);
    return true;
  });
  return added.length === 0 ? current : [...current, ...added];
}
