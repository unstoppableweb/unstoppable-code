import type { FeedItem, FeedItemType } from '@canopy/protocol';
import type { TelemetryRollupScope } from '@/lib/telemetry/telemetry-rollup';
import {
  publishRealtimeEvent,
  revokeRealtimeEventsByPrefix,
} from '@/lib/realtime/publish';
import { loggerFor } from '@/lib/logger';
import { notifyRunFailedItems } from '@/lib/push/run-lifecycle-notifier';
import { queryFeedKeyPage } from './feed-query';
import { hydrateFeedItems } from './feed-hydrate';

const MAX_DERIVED_ITEMS = 200;
const logger = loggerFor('feed-publish');

type FeedOwnerType = 'USER' | 'TEAM' | 'ORGANIZATION';

export interface FeedOwnerScopeRecord {
  ownerType: FeedOwnerType;
  ownerUserId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationId: number | null;
}

export function feedScopeFromOwner(
  record: FeedOwnerScopeRecord,
): TelemetryRollupScope {
  return {
    kind: 'owner',
    ownerType: record.ownerType,
    ownerUserId: record.ownerUserId,
    ownerOrganizationTeamId: record.ownerOrganizationTeamId,
    ownerOrganizationId: record.ownerOrganizationId,
  };
}

export function feedEventId(item: FeedItem): string {
  return `feed.item:${item.id}@${item.occurredAt}`;
}

function feedOwnerScopeIdentity(scope: TelemetryRollupScope): string {
  if (scope.kind !== 'owner') {
    throw new Error('Feed realtime events require a concrete owner scope');
  }
  switch (scope.ownerType) {
    case 'USER':
      return `USER:${scope.ownerUserId}`;
    case 'TEAM':
      return `TEAM:${scope.ownerOrganizationTeamId}`;
    case 'ORGANIZATION':
      return `ORGANIZATION:${scope.ownerOrganizationId}`;
  }
}

function sharedRunFeedEventPrefix(externalId: string): string {
  return `feed.item:run_shared:${externalId}@`;
}

async function publishFeedItem(
  scope: TelemetryRollupScope,
  item: FeedItem,
  eventId = feedEventId(item),
): Promise<void> {
  await publishRealtimeEvent(scope, {
    type: 'feed.item',
    eventId,
    occurredAt: new Date(item.occurredAt),
    payload: item,
  });
}

export async function deriveFeedItemsForWorktrees(
  scope: TelemetryRollupScope,
  worktreeIds: readonly number[],
): Promise<FeedItem[]> {
  const unique = [...new Set(worktreeIds)].filter((id) => Number.isInteger(id));
  if (unique.length === 0) {
    return [];
  }
  const asOf = new Date();
  const keys = await queryFeedKeyPage(scope, asOf, null, MAX_DERIVED_ITEMS, {
    worktreeIds: unique,
  });
  return hydrateFeedItems(scope, asOf, keys);
}

export async function deriveFeedItemForSharedPlan(
  scope: TelemetryRollupScope,
  sharedPlanId: number,
  kind: 'plan_shared' | 'plan_updated',
): Promise<FeedItem | null> {
  if (!Number.isInteger(sharedPlanId)) {
    return null;
  }
  const asOf = new Date();
  const keys = await queryFeedKeyPage(scope, asOf, null, 1, {
    sharedPlanSourceIds: [sharedPlanId],
    types: new Set<FeedItemType>([kind]),
  });
  const items = await hydrateFeedItems(scope, asOf, keys);
  return items[0] ?? null;
}

export async function deriveFeedItemForSharedRun(
  scope: TelemetryRollupScope,
  sharedRunId: number,
): Promise<FeedItem | null> {
  if (!Number.isInteger(sharedRunId)) {
    return null;
  }
  const asOf = new Date();
  const keys = await queryFeedKeyPage(scope, asOf, null, 1, {
    sharedRunSourceIds: [sharedRunId],
    types: new Set<FeedItemType>(['run_shared']),
  });
  const items = await hydrateFeedItems(scope, asOf, keys);
  return items[0] ?? null;
}

export async function publishFeedItems(
  scope: TelemetryRollupScope,
  items: readonly FeedItem[],
): Promise<void> {
  await Promise.allSettled(
    items.map(async (item) => {
      try {
        await publishFeedItem(scope, item);
      } catch (error) {
        logger.error('Failed to publish feed item', {
          eventId: feedEventId(item),
          error,
        });
      }
    }),
  );
}

function notifyRunFailedItemsInBackground(items: readonly FeedItem[]): void {
  if (items.length === 0) {
    return;
  }
  void notifyRunFailedItems(items).catch((error) => {
    logger.error('Failed to notify run_failed feed items', { error });
  });
}

export async function publishFeedItemsForWorktrees(
  scope: TelemetryRollupScope,
  worktreeIds: readonly number[],
): Promise<void> {
  try {
    const items = await deriveFeedItemsForWorktrees(scope, worktreeIds);
    notifyRunFailedItemsInBackground(items);
    if (items.length > 0) {
      await publishFeedItems(scope, items);
    }
  } catch (error) {
    logger.error('Failed to derive feed items for worktrees', { error });
  }
}

export async function publishFeedItemForSharedPlan(
  scope: TelemetryRollupScope,
  sharedPlanId: number,
  kind: 'plan_shared' | 'plan_updated',
): Promise<void> {
  try {
    const item = await deriveFeedItemForSharedPlan(scope, sharedPlanId, kind);
    if (item) {
      await publishFeedItems(scope, [item]);
    }
  } catch (error) {
    logger.error('Failed to derive feed item for shared plan', { error });
  }
}

export async function publishFeedItemForSharedRun(
  scope: TelemetryRollupScope,
  sharedRunId: number,
  options: { revision?: Date } = {},
): Promise<void> {
  try {
    const item = await deriveFeedItemForSharedRun(scope, sharedRunId);
    if (item) {
      const eventId = options.revision
        ? `${feedEventId(item)}#${feedOwnerScopeIdentity(scope)}@${options.revision.toISOString()}`
        : feedEventId(item);
      await publishFeedItem(scope, item, eventId);
    }
  } catch (error) {
    logger.error('Failed to derive feed item for shared run', { error });
  }
}

export async function revokeFeedItemsForSharedRun(
  scope: TelemetryRollupScope,
  externalId: string,
): Promise<void> {
  try {
    await revokeRealtimeEventsByPrefix(
      scope,
      sharedRunFeedEventPrefix(externalId),
    );
  } catch (error) {
    logger.error('Failed to revoke prior shared run feed items', { error });
  }
}
