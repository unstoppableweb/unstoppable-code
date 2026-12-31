'use client';

import { useResourceContext } from '@canopy/ui-app/capability';
import {
  scopeRemoteControlCatalog,
  scopeRemoteControlCatalogFirstScreen,
} from './remote-control-shared-catalogs';

import { useCallback, useMemo } from 'react';
import {
  AUTOMATION_SHARE_SCOPES,
  type ListSharedAutomationsResponse,
  type SharedAutomationSummary,
} from '@canopy/protocol/automations';
import {
  isCuratedAutomationListResponse,
  type CuratedAutomationListResponse,
  type CuratedAutomationSummary,
} from '@canopy/protocol/automation-catalog';
import { isResourceOwner } from '@canopy/protocol/resource-owner';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import {
  useRemoteControlCatalog,
  type RemoteControlCatalogFirstScreen,
  type RemoteControlCatalogPage,
} from './use-remote-control-catalog';
import {
  CURATED_AUTOMATIONS_PATH,
  MARKETPLACE_PAGE_SIZE,
  SHARED_AUTOMATIONS_PATH,
  marketplaceFirstPagePath,
} from '@/lib/first-screen/first-screen-paths';

const PAGE_SIZE = MARKETPLACE_PAGE_SIZE;

const TRIGGER_KINDS: readonly SharedAutomationSummary['triggerKind'][] = [
  'cron',
  'one_time',
];
const ACTION_TYPES: readonly SharedAutomationSummary['actionType'][] = [
  'app_advisor_prompt',
  'standalone_prompt',
  'worktree_prompt',
  'worktree_pipeline',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isShareActor(
  value: unknown,
): value is SharedAutomationSummary['createdBy'] {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    isNullableString(value.name) &&
    isNullableString(value.email)
  );
}

function isSharedAutomationSummary(
  value: unknown,
): value is SharedAutomationSummary {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    TRIGGER_KINDS.some((kind) => kind === value.triggerKind) &&
    ACTION_TYPES.some((type) => type === value.actionType) &&
    typeof value.contentHash === 'string' &&
    AUTOMATION_SHARE_SCOPES.some((scope) => scope === value.shareScope) &&
    isResourceOwner(value.owner) &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' &&
    isShareActor(value.createdBy) &&
    typeof value.canUpdate === 'boolean' &&
    typeof value.canDelete === 'boolean'
  );
}

function isSharedAutomationListResponse(
  value: unknown,
): value is ListSharedAutomationsResponse {
  return (
    isRecord(value) &&
    Array.isArray(value.automations) &&
    value.automations.every(isSharedAutomationSummary) &&
    (value.nextCursor === undefined || typeof value.nextCursor === 'string')
  );
}

function pageUrl(
  path: string,
  cursor: string | null,
  query?: string,
  createdBy?: 'me',
): string {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (cursor) params.set('cursor', cursor);
  if (query) params.set('q', query);
  if (createdBy) params.set('createdBy', createdBy);
  return `${path}?${params.toString()}`;
}

export async function fetchRemoteControlSharedAutomations(
  cursor: string | null,
  signal?: AbortSignal,
  query?: string,
  createdBy?: 'me',
): Promise<ListSharedAutomationsResponse | null> {
  try {
    const response = await fetchBackendUrl(
      pageUrl(SHARED_AUTOMATIONS_PATH, cursor, query, createdBy),
      { signal },
    );
    return sharedAutomationsOf(
      response.status,
      response.ok ? await response.json() : null,
    );
  } catch {
    return null;
  }
}

function sharedAutomationsOf(
  status: number,
  body: unknown,
): ListSharedAutomationsResponse | null {
  if (status === 404) return { automations: [] };
  if (status < 200 || status >= 300) return null;
  if (!isSharedAutomationListResponse(body)) return null;
  return {
    ...body,
    automations: body.automations.filter(
      (automation) => automation.shareScope !== 'private',
    ),
  };
}

export async function fetchRemoteControlCuratedAutomations(
  cursor: string | null,
  signal?: AbortSignal,
  query?: string,
): Promise<CuratedAutomationListResponse | null> {
  try {
    const response = await fetchBackendUrl(
      pageUrl(CURATED_AUTOMATIONS_PATH, cursor, query),
      { signal },
    );
    return curatedAutomationsOf(
      response.status,
      response.ok ? await response.json() : null,
    );
  } catch {
    return null;
  }
}

function curatedAutomationsOf(
  status: number,
  body: unknown,
): CuratedAutomationListResponse | null {
  if (status === 404) return { version: 1, data: [], nextCursor: null };
  if (status < 200 || status >= 300) return null;
  return isCuratedAutomationListResponse(body) ? body : null;
}

async function sharedAutomationsPage(
  cursor: string | null,
  signal: AbortSignal | undefined,
  query: string | undefined,
  createdBy?: 'me',
): Promise<RemoteControlCatalogPage<SharedAutomationSummary> | null> {
  const page = await fetchRemoteControlSharedAutomations(
    cursor,
    signal,
    query,
    createdBy,
  );
  return page
    ? { items: page.automations, nextCursor: page.nextCursor ?? null }
    : null;
}

function ownedSharedAutomationsPage(
  cursor: string | null,
  signal: AbortSignal | undefined,
  query: string | undefined,
): Promise<RemoteControlCatalogPage<SharedAutomationSummary> | null> {
  return sharedAutomationsPage(cursor, signal, query, 'me');
}

async function curatedAutomationsPage(
  cursor: string | null,
  signal: AbortSignal | undefined,
  query: string | undefined,
): Promise<RemoteControlCatalogPage<CuratedAutomationSummary> | null> {
  const page = await fetchRemoteControlCuratedAutomations(
    cursor,
    signal,
    query,
  );
  return page ? { items: page.data, nextCursor: page.nextCursor } : null;
}

const SHARED_AUTOMATIONS_FIRST_SCREEN: RemoteControlCatalogFirstScreen<SharedAutomationSummary> =
  {
    path: marketplaceFirstPagePath(SHARED_AUTOMATIONS_PATH),
    pageOf: (read) => {
      const page = sharedAutomationsOf(read.status, read.body);
      return page
        ? { items: page.automations, nextCursor: page.nextCursor ?? null }
        : null;
    },
  };

const CURATED_AUTOMATIONS_FIRST_SCREEN: RemoteControlCatalogFirstScreen<CuratedAutomationSummary> =
  {
    path: marketplaceFirstPagePath(CURATED_AUTOMATIONS_PATH),
    pageOf: (read) => {
      const page = curatedAutomationsOf(read.status, read.body);
      return page ? { items: page.data, nextCursor: page.nextCursor } : null;
    },
  };

function sharedAutomationId(item: SharedAutomationSummary): string {
  return item.id;
}

function curatedAutomationKey(item: CuratedAutomationSummary): string {
  return item.key;
}

export interface RemoteControlMarketplaceAutomations {
  shared: SharedAutomationSummary[];
  curated: CuratedAutomationSummary[];
  failed: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  loadMore: () => void;
  retry: () => void;
}

export function useRemoteControlMarketplaceAutomations({
  enabled,
  query,
  createdBy,
}: {
  enabled: boolean;
  query: string;
  createdBy?: 'me';
}): RemoteControlMarketplaceAutomations {
  const { context, personalOrganizationId } = useResourceContext();
  const scopedSharedPage = useMemo(
    () =>
      scopeRemoteControlCatalog(
        createdBy ? ownedSharedAutomationsPage : sharedAutomationsPage,
        context,
        personalOrganizationId,
      ),
    [context, createdBy, personalOrganizationId],
  );
  const scopedSharedFirstScreen = useMemo(
    () =>
      scopeRemoteControlCatalogFirstScreen(
        SHARED_AUTOMATIONS_FIRST_SCREEN,
        context,
        personalOrganizationId,
      ),
    [context, personalOrganizationId],
  );
  const shared = useRemoteControlCatalog({
    enabled,
    query,
    fetchPage: scopedSharedPage,
    idOf: sharedAutomationId,
    ...(createdBy ? {} : { firstScreen: scopedSharedFirstScreen }),
  });
  const curated = useRemoteControlCatalog({
    enabled: enabled && !createdBy,
    query,
    fetchPage: curatedAutomationsPage,
    idOf: curatedAutomationKey,
    firstScreen: CURATED_AUTOMATIONS_FIRST_SCREEN,
  });
  const loadingMore = shared.loadingMore || curated.loadingMore;
  const loadMoreShared = shared.loadMore;
  const loadMoreCurated = curated.loadMore;
  const loadMore = useCallback((): void => {
    if (loadingMore) return;
    loadMoreShared();
    loadMoreCurated();
  }, [loadMoreCurated, loadMoreShared, loadingMore]);
  const retryShared = shared.retry;
  const retryCurated = curated.retry;
  const retry = useCallback((): void => {
    retryShared();
    retryCurated();
  }, [retryCurated, retryShared]);

  return useMemo(
    () => ({
      shared: shared.items,
      curated: curated.items,
      failed: shared.failed || curated.failed,
      hasMore: shared.hasMore || curated.hasMore,
      loadingMore,
      loadMore,
      retry,
    }),
    [
      curated.failed,
      curated.hasMore,
      curated.items,
      loadMore,
      loadingMore,
      retry,
      shared.failed,
      shared.hasMore,
      shared.items,
    ],
  );
}
