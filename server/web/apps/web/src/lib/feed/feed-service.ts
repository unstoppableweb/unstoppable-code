// ---------------------------------------------------------------------------
// Team activity feed service (CAN-373).
//
// Orchestrates the keyset key query and hydration into the wire DTOs. The
// snapshot instant `asOf` is frozen on the first page and threaded through the
// cursor so paging is duplicate-free and skip-free even as new telemetry syncs
// arrive mid-pagination.
// ---------------------------------------------------------------------------

import type {
  FeedItem,
  FeedItemPermalinkResponse,
  FeedItemType,
  FeedPageResponse,
  WorktreeSummaryHistoryEntry,
  WorktreeSummaryHistoryResponse,
} from '@canopy/protocol';
import type { TelemetryRollupScope } from '@/lib/telemetry/telemetry-rollup';
import { buildOwnerScopeFilter } from '@/lib/telemetry/telemetry-rollup';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { TeamServiceError } from '@/lib/teams/team-service';
import {
  createConcurrencyGate,
  defaultQueryConcurrency,
} from '@/lib/concurrency';
import { decodeFeedCursor, encodeFeedCursor } from './feed-cursor';
import { hydrateFeedItems } from './feed-hydrate';
import {
  queryFeedKeyExists,
  queryFeedKeyPage,
  queryFeedWindow,
  resolveAnchorKey,
} from './feed-query';
import type { FeedCursorPayload, FeedFilters, FeedKeyRow } from './feed-types';

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;
const WINDOW_DEFAULT = 15;
const WINDOW_MAX = 50;

function clampLimit(
  limit: number | undefined,
  fallback: number,
  max: number,
): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return fallback;
  }
  const floored = Math.floor(limit);
  if (floored < 1) {
    return 1;
  }
  return Math.min(floored, max);
}

export async function getTeamActivityFeed(
  scope: TelemetryRollupScope,
  options: {
    cursor?: string;
    limit?: number;
    filters?: FeedFilters;
    strictCursor?: boolean;
  } = {},
): Promise<FeedPageResponse> {
  const limit = clampLimit(options.limit, DEFAULT_LIMIT, MAX_LIMIT);

  const decoded = options.cursor ? decodeFeedCursor(options.cursor) : null;
  const filters = options.filters ?? {};
  if (options.strictCursor === true && options.cursor !== undefined) {
    if (decoded === null) {
      throw new TeamServiceError(400, 'The activity cursor is invalid.');
    }
    const cursor = {
      occurredAt: new Date(decoded.occurredAt),
      itemType: decoded.itemType,
      sourceId: decoded.sourceId,
    };
    const cursorIsVisible = await queryFeedKeyExists(
      scope,
      new Date(decoded.asOf),
      cursor,
      filters,
    );
    if (!cursorIsVisible) {
      throw new TeamServiceError(400, 'The activity cursor is invalid.');
    }
  }

  // First page (no cursor, or malformed) freezes asOf = now().
  const asOf = decoded ? new Date(decoded.asOf) : new Date();
  const keyCursor = decoded
    ? {
        occurredAt: new Date(decoded.occurredAt),
        itemType: decoded.itemType,
        sourceId: decoded.sourceId,
      }
    : null;

  const keyRows = await queryFeedKeyPage(
    scope,
    asOf,
    keyCursor,
    limit,
    filters,
  );

  const hasMore = keyRows.length > limit;
  const pageKeys = hasMore ? keyRows.slice(0, limit) : keyRows;

  const items = await hydrateFeedItems(scope, asOf, pageKeys);

  let nextCursor: string | null = null;
  if (hasMore && pageKeys.length > 0) {
    const last = pageKeys[pageKeys.length - 1];
    nextCursor = encodeFeedCursor(keyToCursor(asOf, last));
  }

  return { items, nextCursor };
}

function keyToCursor(asOf: Date, key: FeedKeyRow): FeedCursorPayload {
  return {
    v: 1,
    asOf: asOf.toISOString(),
    occurredAt: key.occurred_at.toISOString(),
    itemType: key.item_type,
    sourceId: key.source_id,
  };
}

// ===========================================================================
// Stable-id parsing for permalinks.
// ===========================================================================

interface ParsedStableId {
  itemType: FeedItemType;
  externalId?: string;
  worktreeExternalId?: string;
  clientChatId?: string;
}

const ID_PREFIX_TO_TYPE: Record<string, FeedItemType> = {
  pr_opened: 'pr_opened',
  pr_merged: 'pr_merged',
  plan_approved: 'plan_approved',
  plan_shared: 'plan_shared',
  plan_updated: 'plan_updated',
  run_shared: 'run_shared',
  worktree_started: 'worktree_started',
  worktree_updated: 'worktree_updated',
  pipeline_run: 'pipeline_run',
  run_failed: 'run_failed',
};

/**
 * A freshly-loaded (hard-navigation / SSR) permalink can deliver the route
 * segment still percent-encoded (`session%3Auuid%3Achat-...`) instead of the
 * decoded `session:uuid:chat-...`. The literal-colon checks below then fail and
 * the permalink 404s. Decode defensively until a literal colon appears (the
 * prefix delimiter is always a real colon once decoded), but stop as soon as one
 * is present so a clientChatId that legitimately contains `%` is never mangled.
 */
function decodeStableId(raw: string): string {
  let current = raw;
  for (let i = 0; i < 3; i++) {
    if (current.includes(':') || !current.includes('%')) {
      return current;
    }
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) {
        return current;
      }
      current = decoded;
    } catch {
      // Malformed percent-encoding: hand back what we have and let the parser
      // reject it.
      return current;
    }
  }
  return current;
}

function parseStableId(rawStableId: string): ParsedStableId | null {
  const stableId = decodeStableId(rawStableId);
  // session ids: `session:{worktreeExternalId}:{clientChatId}` — the worktree
  // external id is a UUID (no colons) and clientChatId may itself contain
  // colons, so split on the first colon after the prefix.
  if (stableId.startsWith('session:')) {
    const rest = stableId.slice('session:'.length);
    const firstColon = rest.indexOf(':');
    if (firstColon <= 0) {
      return null;
    }
    const worktreeExternalId = rest.slice(0, firstColon);
    const clientChatId = rest.slice(firstColon + 1);
    if (!isUuid(worktreeExternalId) || clientChatId.length === 0) {
      return null;
    }
    return { itemType: 'agent_session', worktreeExternalId, clientChatId };
  }

  const firstColon = stableId.indexOf(':');
  if (firstColon <= 0) {
    return null;
  }
  const prefix = stableId.slice(0, firstColon);
  const externalId = stableId.slice(firstColon + 1);
  const itemType = ID_PREFIX_TO_TYPE[prefix];
  if (itemType === undefined || externalId.length === 0) {
    return null;
  }
  return { itemType, externalId };
}

export async function getFeedItemPermalink(
  scope: TelemetryRollupScope,
  stableId: string,
  options: { before?: number; after?: number } = {},
): Promise<FeedItemPermalinkResponse | null> {
  const parsed = parseStableId(stableId);
  if (!parsed) {
    return null;
  }

  const anchor = await resolveAnchorKey(scope, parsed.itemType, {
    externalId: parsed.externalId,
    worktreeExternalId: parsed.worktreeExternalId,
    clientChatId: parsed.clientChatId,
  });
  if (!anchor) {
    return null;
  }

  const before = clampLimit(options.before, WINDOW_DEFAULT, WINDOW_MAX);
  const after = clampLimit(options.after, WINDOW_DEFAULT, WINDOW_MAX);

  // Freeze asOf for the whole permalink response so the window is consistent.
  const asOf = new Date();

  const window = await queryFeedWindow(scope, asOf, anchor.key, before, after);
  const gate = createConcurrencyGate(defaultQueryConcurrency());

  const [anchorItems, newerItems, olderItems] = await Promise.all([
    hydrateFeedItems(scope, asOf, [anchor.row], gate),
    hydrateFeedItems(scope, asOf, window.newer, gate),
    hydrateFeedItems(scope, asOf, window.older, gate),
  ]);

  const anchorItem: FeedItem | undefined = anchorItems[0];
  if (!anchorItem) {
    return null;
  }

  const forwardCursor =
    window.newer.length > 0
      ? encodeFeedCursor(keyToCursor(asOf, window.newer[0]))
      : null;
  const backwardCursor =
    window.older.length > 0
      ? encodeFeedCursor(
          keyToCursor(asOf, window.older[window.older.length - 1]),
        )
      : null;

  return {
    anchor: anchorItem,
    newer: newerItems,
    older: olderItems,
    forwardCursor,
    backwardCursor,
  };
}

// ===========================================================================
// Worktree summary history (append-on-change timeline under a feed card).
// ===========================================================================

const SUMMARY_HISTORY_DEFAULT_LIMIT = 5;
const SUMMARY_HISTORY_MAX_LIMIT = 100;

interface SummaryHistoryCursor {
  generatedAt: string;
  id: number;
}

function encodeSummaryHistoryCursor(cursor: SummaryHistoryCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function decodeSummaryHistoryCursor(raw: string): SummaryHistoryCursor | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    // Malformed cursor → treat as no cursor.
    return null;
  }
  if (!isRecord(decoded)) {
    return null;
  }
  const generatedAt = decoded.generatedAt;
  const id = decoded.id;
  if (
    typeof generatedAt === 'string' &&
    typeof id === 'number' &&
    Number.isInteger(id) &&
    !Number.isNaN(new Date(generatedAt).getTime())
  ) {
    return { generatedAt, id };
  }
  return null;
}

/**
 * Page a worktree's summary-snapshot history, newest-first. The feed item id is
 * `worktree_updated:<worktreeExternalId>`; the parent worktree is resolved under
 * `buildOwnerScopeFilter(scope)` so ACL is enforced at the parent (returns null
 * when the worktree is out of scope or unknown). Keyset-paged on
 * `(generatedAt, id)` so paging is duplicate-free as new snapshots sync in.
 */
export async function getWorktreeSummaryHistory(
  scope: TelemetryRollupScope,
  stableId: string,
  options: { cursor?: string; limit?: number } = {},
): Promise<WorktreeSummaryHistoryResponse | null> {
  const parsed = parseStableId(stableId);
  if (
    !parsed ||
    parsed.itemType !== 'worktree_updated' ||
    parsed.externalId === undefined ||
    !isUuid(parsed.externalId)
  ) {
    return null;
  }

  const worktree = await prisma.worktree.findFirst({
    where: { externalId: parsed.externalId, ...buildOwnerScopeFilter(scope) },
    select: { id: true },
  });
  if (!worktree) {
    return null;
  }

  const limit = clampLimit(
    options.limit,
    SUMMARY_HISTORY_DEFAULT_LIMIT,
    SUMMARY_HISTORY_MAX_LIMIT,
  );
  const cursor =
    options.cursor !== undefined
      ? decodeSummaryHistoryCursor(options.cursor)
      : null;

  const rows = await prisma.worktreeSummary.findMany({
    where: {
      worktreeId: worktree.id,
      ...(cursor
        ? {
            OR: [
              { generatedAt: { lt: new Date(cursor.generatedAt) } },
              {
                generatedAt: new Date(cursor.generatedAt),
                id: { lt: cursor.id },
              },
            ],
          }
        : {}),
    },
    orderBy: [{ generatedAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    select: { id: true, externalId: true, summary: true, generatedAt: true },
  });

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const entries: WorktreeSummaryHistoryEntry[] = page.map((row) => ({
    id: row.externalId,
    summary: row.summary,
    generatedAt: row.generatedAt.toISOString(),
  }));

  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeSummaryHistoryCursor({
          generatedAt: last.generatedAt.toISOString(),
          id: last.id,
        })
      : null;

  return { entries, nextCursor };
}

// ===========================================================================
// Member-filter resolution.
// ===========================================================================

/**
 * Resolve a member's external id (UUID) to its internal `User.id` for the feed
 * member filter. Returns null when the value is not a UUID or no user matches,
 * so the route can ignore an unresolvable filter rather than narrowing to a
 * non-existent actor.
 */
export async function resolveActorInternalId(
  externalId: string,
): Promise<number | null> {
  if (!isUuid(externalId)) {
    return null;
  }
  const user = await prisma.user.findUnique({
    where: { externalId },
    select: { id: true },
  });
  return user?.id ?? null;
}
