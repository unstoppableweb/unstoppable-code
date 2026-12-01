// ---------------------------------------------------------------------------
// Feed-on-write realtime publishing (CAN-389).
//
// Producers call into this module *post-commit* to push `feed.item` realtime
// events for the entities a write touched. Rather than re-implement the feed's
// aggregation / terminal-state detection, we re-derive the authoritative feed
// items by constraining the existing key query (`feed-query.ts`) + hydration
// (`feed-hydrate.ts`) to the touched source rows, so the live signal can never
// drift from what the durable read path would return.
//
// `feedEventId` makes re-syncs idempotent: an unchanged card produces the same
// event id (dropped by `publishRealtimeEvent`'s `ON CONFLICT DO NOTHING`),
// while cards that update in place re-emit because their `occurredAt` advances.
//
// Everything here is best-effort: publishing must NEVER fail the write that
// triggered it, so every entry point swallows (and logs) its own errors. The
// feed is only the live signal; the durable feed is unaffected.
// ---------------------------------------------------------------------------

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

/**
 * Upper bound on items re-derived for a single write. A telemetry ingest only
 * touches a handful of worktrees, each producing at most one card per feed
 * type, so this is a generous ceiling that should never be reached in practice.
 */
const MAX_DERIVED_ITEMS = 200;
const logger = loggerFor('feed-publish');

/** Owner-type values that surface on the team/org feed (including USER-private). */
type FeedOwnerType = 'USER' | 'TEAM' | 'ORGANIZATION';

/** Minimal owner-scope shape a publish caller can supply from a DB row. */
export interface FeedOwnerScopeRecord {
  ownerType: FeedOwnerType;
  ownerUserId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationId: number | null;
}

/**
 * Build a `TelemetryRollupScope` from a record carrying owner columns (e.g. a
 * `SharedPlan` row or a resolved `SharedResourceOwnerData`). Keeps the publish
 * call sites free of enum juggling between the per-model owner enums.
 */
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

/**
 * Deterministic, re-emit-safe realtime event id for a feed item. `item.id` is
 * the stable, scope-unique card id; appending `occurredAt` yields a fresh event
 * for cards that advance in place (`worktree_updated`, `plan_updated`,
 * `agent_session`) while keeping re-syncs of an unchanged card idempotent.
 */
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

/**
 * Re-derive the current feed items for the given internal worktree ids within a
 * team/org scope. Returns `[]` for an empty/duplicate-only id list.
 */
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

/**
 * Re-derive a single shared plan's feed item (`plan_shared` or `plan_updated`)
 * for a team/org scope. Returns `null` when the plan does not currently produce
 * that card (e.g. a `plan_updated` derive for a plan that was only ever shared).
 */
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

/**
 * Re-derive a single shared run's `run_shared` feed item for an org scope.
 * Returns `null` when the run does not currently produce that card.
 */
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

/**
 * Publish a batch of already-derived feed items. Each publish is independently
 * best-effort: a failure on one item is logged and swallowed so the rest still
 * publish and the triggering write is never affected.
 */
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

/**
 * Derive feed items for the worktrees touched by a write, trigger run-failed
 * push notifications, and publish team/org realtime feed items. USER-private
 * scope skips realtime feed publishing but still participates in push
 * notification derivation. Fully best-effort: derivation or publish failures
 * are logged and swallowed.
 *
 * Completed-run handoffs are deliberately absent here: the scheduled settle
 * sweep derives those after the desktop has gone quiet. `run_failed` remains
 * on ingest because it is fed directly from the derived items.
 */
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

/**
 * Derive and publish a single shared plan's feed item. No-op for USER-private
 * scope. Fully best-effort: derivation or publish failures are logged and
 * swallowed.
 */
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

/**
 * Derive and publish a single shared run's `run_shared` feed item (CAN-395).
 * Publishes to the authorized owner bucket. Fully best-effort: derivation or publish
 * failures are logged and swallowed.
 */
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

/**
 * Remove every durable `run_shared` event for this run from one audience.
 * Audience moves use a prefix because historical events may have either the
 * legacy identity or a newer scope/revision suffix.
 */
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
