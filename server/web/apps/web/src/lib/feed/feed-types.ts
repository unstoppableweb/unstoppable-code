import type { FeedItemType } from '@canopy/protocol';

export interface FeedKeyRow {
  occurred_at: Date;
  item_type: FeedItemType;
  source_id: number;
  worktree_id: number | null;
  client_chat_id: string | null;
}

export interface FeedCursorPayload {
  v: 1;
  asOf: string;
  occurredAt: string;
  itemType: FeedItemType;
  sourceId: number;
}

export interface FeedFilters {
  types?: Set<FeedItemType>;
  actorInternalId?: number;
  q?: string;
  worktreeIds?: number[];
  sharedPlanSourceIds?: number[];
  sharedRunSourceIds?: number[];
}
