'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CloudRepositoryFailureCode } from '@canopy/protocol/settings/cloud-repository-contracts';
import type { GitHubRepositoryCreationCapabilityDto } from '@canopy/protocol/settings/account-github';
import type {
  GitHubCloudRepositoryDto,
  GitHubCloudRepositoryPageDto,
} from '@canopy/protocol/settings/github-cloud-repository-listing';
import { GITHUB_REPOSITORY_QUERY_MAX_LENGTH } from '@canopy/protocol/settings/organization-repositories';
import {
  fetchGitHubCloudRepositoryPage,
  fetchGitHubRepositoryCreationCapability,
  gitHubCloudRepositoryErrorMessage,
  isGitHubCloudRepositoryApiError,
  type GitHubCloudRepositoryApiAction,
} from './github-cloud-api';
import {
  GITHUB_CLOUD_REPOSITORY_SEARCH_DEBOUNCE_MS,
  mergeRepositoryPage,
} from './github-cloud-repository-pages';
import { useGitHubCloudRepositoryTransport } from './github-cloud-host';

export interface GitHubCloudRepositoryRequestFailure {
  readonly code: CloudRepositoryFailureCode | null;
  readonly message: string;
}

function requestFailure(
  error: unknown,
  action: GitHubCloudRepositoryApiAction,
): GitHubCloudRepositoryRequestFailure {
  return {
    code: isGitHubCloudRepositoryApiError(error) ? error.code : null,
    message: gitHubCloudRepositoryErrorMessage(error, action),
  };
}

function normalizeQuery(query: string): string {
  return query.trim().slice(0, GITHUB_REPOSITORY_QUERY_MAX_LENGTH);
}

export interface UseGitHubCloudRepositoriesOptions {
  readonly userId: string;
  readonly installationId: string | null;
  readonly connectionGeneration: string;
  readonly query: string;
  readonly enabled: boolean;
}

export interface GitHubCloudRepositories {
  readonly listKey: string;
  readonly repositories: readonly GitHubCloudRepositoryDto[];
  readonly appliedQuery: string;
  readonly totalCount: number;
  readonly repositorySelection: GitHubCloudRepositoryPageDto['repositorySelection'];
  readonly nextCursor: number | null;
  readonly searchIncomplete: boolean;
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly failure: GitHubCloudRepositoryRequestFailure | null;
  readonly loadingMore: boolean;
  readonly pageFailure: GitHubCloudRepositoryRequestFailure | null;
  readonly retry: () => void;
  readonly loadMore: () => void;
}

interface ListingState {
  readonly key: string;
  readonly phase: 'pending' | 'loaded' | 'failed';
  readonly repositories: readonly GitHubCloudRepositoryDto[];
  readonly totalCount: number;
  readonly repositorySelection: GitHubCloudRepositoryPageDto['repositorySelection'];
  readonly nextCursor: number | null;
  readonly searchIncomplete: boolean;
  readonly failure: GitHubCloudRepositoryRequestFailure | null;
  readonly loadingMore: boolean;
  readonly pageFailure: GitHubCloudRepositoryRequestFailure | null;
  readonly attempt: number;
}

function initialListing(key: string): ListingState {
  return {
    key,
    phase: 'pending',
    repositories: [],
    totalCount: 0,
    repositorySelection: null,
    nextCursor: null,
    searchIncomplete: false,
    failure: null,
    loadingMore: false,
    pageFailure: null,
    attempt: 0,
  };
}

function forKey(
  key: string,
  update: (state: ListingState) => ListingState,
): (state: ListingState) => ListingState {
  return (state) => (state.key === key ? update(state) : state);
}

function useDebouncedQuery(query: string): string {
  const [applied, setApplied] = useState(() => normalizeQuery(query));
  const next = normalizeQuery(query);
  useEffect(() => {
    if (next === applied) return undefined;
    const timer = setTimeout(
      () => setApplied(next),
      GITHUB_CLOUD_REPOSITORY_SEARCH_DEBOUNCE_MS,
    );
    return (): void => clearTimeout(timer);
  }, [applied, next]);
  return applied;
}

export function useGitHubCloudRepositories({
  userId,
  installationId,
  connectionGeneration,
  query,
  enabled,
}: UseGitHubCloudRepositoriesOptions): GitHubCloudRepositories {
  const transport = useGitHubCloudRepositoryTransport();
  const appliedQuery = useDebouncedQuery(query);
  const key = JSON.stringify([
    userId,
    installationId,
    connectionGeneration,
    appliedQuery,
  ]);
  const [stored, setState] = useState<ListingState>(() => initialListing(key));
  if (stored.key !== key) {
    setState(initialListing(key));
  }
  const state = stored.key === key ? stored : initialListing(key);
  const active = enabled && installationId !== null;

  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  });
  const moreRef = useRef<{
    controller: AbortController;
    generation: number;
  } | null>(null);
  const moreGenerationRef = useRef(0);

  const abortMore = useCallback((): void => {
    moreGenerationRef.current += 1;
    moreRef.current?.controller.abort();
    moreRef.current = null;
  }, []);

  const wantsFirstPage = active && state.phase === 'pending';
  useEffect(() => {
    if (!wantsFirstPage || installationId === null) return undefined;
    const controller = new AbortController();
    let current = true;
    fetchGitHubCloudRepositoryPage(
      transport,
      { installationId, cursor: 1, query: appliedQuery },
      controller.signal,
    ).then(
      (page) => {
        if (!current) return;
        setState(
          forKey(key, (previous) => ({
            ...previous,
            phase: 'loaded',
            repositories: mergeRepositoryPage([], page.repositories),
            totalCount: page.totalCount,
            repositorySelection: page.repositorySelection,
            nextCursor: page.nextCursor,
            searchIncomplete: page.searchIncomplete,
            failure: null,
          })),
        );
      },
      (error: unknown) => {
        if (!current) return;
        setState(
          forKey(key, (previous) => ({
            ...previous,
            phase: 'failed',
            failure: requestFailure(error, 'list'),
          })),
        );
      },
    );
    return (): void => {
      current = false;
      controller.abort();
    };
  }, [
    appliedQuery,
    installationId,
    key,
    state.attempt,
    transport,
    wantsFirstPage,
  ]);

  useEffect(() => {
    if (!active) return undefined;
    return (): void => {
      abortMore();
      setState(
        forKey(key, (previous) =>
          previous.loadingMore ? { ...previous, loadingMore: false } : previous,
        ),
      );
    };
  }, [abortMore, active, key]);

  const retry = useCallback((): void => {
    setState(
      forKey(key, (previous) =>
        previous.phase === 'failed'
          ? {
              ...previous,
              phase: 'pending',
              failure: null,
              attempt: previous.attempt + 1,
            }
          : previous,
      ),
    );
  }, [key]);

  const loadMore = useCallback((): void => {
    const latest = stateRef.current;
    const cursor = latest.nextCursor;
    if (
      !active ||
      installationId === null ||
      latest.key !== key ||
      latest.phase !== 'loaded' ||
      latest.loadingMore ||
      cursor === null
    ) {
      return;
    }
    abortMore();
    const controller = new AbortController();
    const generation = moreGenerationRef.current;
    moreRef.current = { controller, generation };
    stateRef.current = { ...latest, loadingMore: true, pageFailure: null };
    setState(
      forKey(key, (previous) => ({
        ...previous,
        loadingMore: true,
        pageFailure: null,
      })),
    );
    fetchGitHubCloudRepositoryPage(
      transport,
      { installationId, cursor, query: appliedQuery },
      controller.signal,
    ).then(
      (page) => {
        if (generation !== moreGenerationRef.current) return;
        moreRef.current = null;
        setState(
          forKey(key, (previous) => ({
            ...previous,
            loadingMore: false,
            repositories: mergeRepositoryPage(
              previous.repositories,
              page.repositories,
            ),
            totalCount: page.totalCount,
            repositorySelection: page.repositorySelection,
            nextCursor: page.nextCursor,
            searchIncomplete: page.searchIncomplete,
          })),
        );
      },
      (error: unknown) => {
        if (generation !== moreGenerationRef.current) return;
        moreRef.current = null;
        setState(
          forKey(key, (previous) => ({
            ...previous,
            loadingMore: false,
            pageFailure: requestFailure(error, 'list'),
          })),
        );
      },
    );
  }, [abortMore, active, appliedQuery, installationId, key, transport]);

  return {
    listKey: key,
    repositories: state.repositories,
    appliedQuery,
    totalCount: state.totalCount,
    repositorySelection: state.repositorySelection,
    nextCursor: state.nextCursor,
    searchIncomplete: state.searchIncomplete,
    loading: wantsFirstPage,
    loaded: state.phase === 'loaded',
    failure: state.failure,
    loadingMore: active && state.loadingMore,
    pageFailure: state.pageFailure,
    retry,
    loadMore,
  };
}

export interface UseGitHubRepositoryCreationCapabilityOptions {
  readonly userId: string;
  readonly installationId: string | null;
  readonly connectionGeneration: string;
  readonly enabled: boolean;
}

export interface GitHubRepositoryCreationCapabilityCheck {
  readonly status: 'idle' | 'checking' | 'answered' | 'failed';
  readonly capability: GitHubRepositoryCreationCapabilityDto | null;
  readonly failure: GitHubCloudRepositoryRequestFailure | null;
  readonly check: () => void;
}

interface CapabilityState {
  readonly key: string;
  readonly capability: GitHubRepositoryCreationCapabilityDto | null;
  readonly failure: GitHubCloudRepositoryRequestFailure | null;
  readonly attempt: number;
  readonly answered: number | null;
}

function initialCapability(key: string): CapabilityState {
  return { key, capability: null, failure: null, attempt: 0, answered: null };
}

export function useGitHubRepositoryCreationCapability({
  userId,
  installationId,
  connectionGeneration,
  enabled,
}: UseGitHubRepositoryCreationCapabilityOptions): GitHubRepositoryCreationCapabilityCheck {
  const transport = useGitHubCloudRepositoryTransport();
  const key = JSON.stringify([userId, installationId, connectionGeneration]);
  const [stored, setState] = useState<CapabilityState>(() =>
    initialCapability(key),
  );
  if (stored.key !== key) setState(initialCapability(key));
  const state = stored.key === key ? stored : initialCapability(key);
  const active = enabled && installationId !== null;
  const wanted = active && state.answered !== state.attempt;

  useEffect(() => {
    if (!wanted || installationId === null) return undefined;
    const controller = new AbortController();
    const attempt = state.attempt;
    let current = true;
    const settle = (
      patch: Pick<CapabilityState, 'capability' | 'failure'>,
    ): void => {
      if (!current) return;
      setState((previous) =>
        previous.key === key && previous.attempt === attempt
          ? { ...previous, ...patch, answered: attempt }
          : previous,
      );
    };
    fetchGitHubRepositoryCreationCapability(
      transport,
      installationId,
      controller.signal,
    ).then(
      (capability) => settle({ capability, failure: null }),
      (error: unknown) =>
        settle({
          capability: null,
          failure: requestFailure(error, 'capability'),
        }),
    );
    return (): void => {
      current = false;
      controller.abort();
    };
  }, [installationId, key, state.attempt, transport, wanted]);

  const check = useCallback((): void => {
    setState((previous) =>
      previous.key === key
        ? { ...previous, attempt: previous.attempt + 1 }
        : previous,
    );
  }, [key]);

  let status: GitHubRepositoryCreationCapabilityCheck['status'] = 'idle';
  if (wanted) status = 'checking';
  else if (active && state.failure !== null) status = 'failed';
  else if (active && state.capability !== null) status = 'answered';
  return {
    status,
    capability: active ? state.capability : null,
    failure: active ? state.failure : null,
    check,
  };
}
