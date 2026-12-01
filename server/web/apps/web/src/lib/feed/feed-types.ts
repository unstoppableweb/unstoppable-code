// ---------------------------------------------------------------------------
// Internal feed types (CAN-373).
//
// These are server-internal shapes used while assembling the team activity
// feed. The serializable READ DTOs that cross the API boundary live in
// `@canopy/protocol/feed` and are re-exported below for convenience.
// ---------------------------------------------------------------------------

import type { FeedItemType } from '@canopy/protocol';

/**
 * A single keyset row produced by the union-all key query. Every feed branch
 * normalizes to this shape so the outer keyset predicate can order across all
 * eight item types with one comparator.
 *
 * `occurred_at` is the newest-first sort instant. `source_id` is the row's
 * server primary-key id for its source table (the PR id, plan id, worktree id,
 * pipeline-run id, or — for aggregated branches — the representative turn id).
 */
export interface FeedKeyRow {
  occurred_at: Date;
  item_type: FeedItemType;
  source_id: number;
  /** Server `Worktree.id` for branches that have one; null otherwise. */
  worktree_id: number | null;
  /** Client chat id for session/run_failed branches; null otherwise. */
  client_chat_id: string | null;
}

/**
 * Opaque keyset cursor payload. Base64url-encoded into the wire `nextCursor`.
 *
 * `asOf` is frozen on the first page and threaded through every subsequent
 * page so late-arriving rows (synced after the first request) never shift the
 * window — preventing both duplicates and skips while paging.
 */
export interface FeedCursorPayload {
  v: 1;
  /** ISO instant the feed snapshot was frozen at. */
  asOf: string;
  /** ISO `occurred_at` of the last item on the previous page. */
  occurredAt: string;
  itemType: FeedItemType;
  sourceId: number;
}

/**
 * Server-side feed filters (CAN-373 follow-up). All dimensions are optional and
 * combine with AND. Only the listing path (`getTeamActivityFeed` ->
 * `queryFeedKeyPage`) honors these; permalink resolution
 * (`resolveAnchorKey` / `queryFeedWindow`) never receives filters.
 */
export interface FeedFilters {
  /**
   * Restrict the union to these item types. Undefined or an empty set means all
   * types are included.
   */
  types?: Set<FeedItemType>;
  /**
   * Internal `User.id` of the actor to filter by. Mirrors the actor the feed
   * displays: `COALESCE(owner_user_id, created_by_user_id)`.
   */
  actorInternalId?: number;
  /**
   * Free-text query matched case-insensitively (ILIKE) against each branch's
   * primary text column(s). Branches with no text column (agent_session) are
   * excluded from results while a non-empty query is active.
   */
  q?: string;
  /**
   * Restrict the worktree-bearing branches to these internal `Worktree.id`s.
   * When set, the shared-plan branches (`plan_shared` / `plan_updated`), which
   * have no worktree, are excluded entirely. Used by the realtime feed-publish
   * derivation (`feed-publish.ts`) to re-derive items for the worktrees touched
   * by a write. An empty array matches no rows. The listing/permalink paths
   * never set this.
   */
  worktreeIds?: number[];
  /**
   * Restrict the shared-plan branches (`plan_shared` / `plan_updated`) to these
   * internal `SharedPlan.id`s. When set, every non-shared-plan branch is
   * excluded entirely. Used by `feed-publish.ts` to re-derive a single shared
   * plan's item. An empty array matches no rows. The listing/permalink paths
   * never set this.
   */
  sharedPlanSourceIds?: number[];
  /**
   * Restrict the shared-run branch (`run_shared`) to these internal
   * `SharedRun.id`s. When set, every non-shared-run branch is excluded entirely.
   * Used by `feed-publish.ts` to re-derive a single shared run's item (CAN-395).
   * An empty array matches no rows. The listing/permalink paths never set this.
   */
  sharedRunSourceIds?: number[];
}
