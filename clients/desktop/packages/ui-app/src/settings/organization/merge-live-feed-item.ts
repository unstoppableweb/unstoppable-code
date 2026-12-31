import type { FeedItem } from '@canopy/protocol';
import type { TeamFeedFilters } from './team-api';

export function feedItemMatchesClientFilters(
  item: FeedItem,
  filters: TeamFeedFilters,
): boolean {
  if (
    filters.types &&
    filters.types.length > 0 &&
    !filters.types.includes(item.type)
  ) {
    return false;
  }
  if (filters.actorId && item.actor.userId !== filters.actorId) {
    return false;
  }
  return true;
}

function compareFeedListOrder(a: FeedItem, b: FeedItem): number {
  if (a.occurredAt !== b.occurredAt) {
    return a.occurredAt < b.occurredAt ? 1 : -1;
  }
  if (a.type !== b.type) {
    return a.type < b.type ? -1 : 1;
  }
  if (a.id !== b.id) {
    return a.id < b.id ? 1 : -1;
  }
  return 0;
}

export function mergeLiveFeedItem(
  items: FeedItem[],
  item: FeedItem,
  filters: TeamFeedFilters,
): FeedItem[] {
  if (!feedItemMatchesClientFilters(item, filters)) {
    return items;
  }
  const withoutDuplicate = items.filter((existing) => existing.id !== item.id);
  const insertAt = withoutDuplicate.findIndex(
    (existing) => compareFeedListOrder(item, existing) < 0,
  );
  if (insertAt === -1) {
    return [...withoutDuplicate, item];
  }
  return [
    ...withoutDuplicate.slice(0, insertAt),
    item,
    ...withoutDuplicate.slice(insertAt),
  ];
}
