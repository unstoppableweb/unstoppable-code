import {
  capturedWorktreeIdForStorageKey,
  capturedWorktreeKeysFor,
  worktreeIdOfRow,
  worktreeRowFor,
  worktreeRowsForWorkspace,
} from './worktree-storage-keys';

/**
 * The worktree ID the desktop publishes to hosted services: Portal
 * snapshots, entities, events and replies, telemetry sync, shared plan and
 * run sync, and desktop inventory documents (D5 in
 * docs/planning/2026-10-25-worktree-uuid-identity).
 *
 * Every emission of a worktree ID to a hosted service resolves it here, once,
 * at the field that carries it, through the process-installed row source and
 * stat-fingerprinted cache described by worktree-storage-keys.
 *
 * For a row of the given workspace, the published ID is
 * `storageKey ?? uuid`, the same value as its storage key, so pre-existing
 * worktrees keep the identity hosted services already hold.
 * `worktreeIdForPublishedId` maps a published ID back to the row's ID by
 * exact match among the workspace's rows, never by display name. A value that
 * names no row, including special scopes, Cowork entries and removed
 * worktrees, resolves to itself, so resolving an already-published value
 * again returns it unchanged.
 */

type WorktreeRow = NonNullable<ReturnType<typeof worktreeRowFor>>;

interface PublishedRowIndex {
  readonly rows: readonly WorktreeRow[];
  readonly byPublishedId: ReadonlyMap<string, WorktreeRow>;
}

const publishedRowsByWorkspace = new Map<string, PublishedRowIndex>();

function publishedRowIndexFor(
  workspaceId: string,
  rows: readonly WorktreeRow[],
): ReadonlyMap<string, WorktreeRow> {
  const cached = publishedRowsByWorkspace.get(workspaceId);
  if (cached?.rows === rows) return cached.byPublishedId;
  const byPublishedId = new Map<string, WorktreeRow>();
  for (const row of rows) {
    byPublishedId.set(worktreePublishedIdOfRow(row), row);
  }
  publishedRowsByWorkspace.set(workspaceId, { rows, byPublishedId });
  return byPublishedId;
}

/** The ID hosted services know a worktree by. */
export function worktreePublishedId(
  workspaceId: string,
  worktreeId: string,
): string {
  const captured = capturedWorktreeKeysFor(workspaceId, worktreeId);
  if (captured) return captured.storageKey;
  const row = worktreeRowFor(workspaceId, worktreeId);
  return row ? worktreePublishedIdOfRow(row) : worktreeId;
}

/**
 * The published ID of a row the caller has already read, so a caller that
 * matches many rows (Portal ingress) needs no lookup per row.
 */
export function worktreePublishedIdOfRow(row: {
  readonly uuid: string;
  readonly storageKey?: string;
}): string {
  return row.storageKey ?? row.uuid;
}

/** The worktree ID whose published ID is `publishedId`. */
export function worktreeIdForPublishedId(
  workspaceId: string,
  publishedId: string,
): string {
  const capturedId = capturedWorktreeIdForStorageKey(workspaceId, publishedId);
  if (capturedId !== undefined) return capturedId;
  const rows = worktreeRowsForWorkspace(workspaceId);
  if (!rows) return publishedId;
  const row = publishedRowIndexFor(workspaceId, rows).get(publishedId);
  return row ? worktreeIdOfRow(row) : publishedId;
}
