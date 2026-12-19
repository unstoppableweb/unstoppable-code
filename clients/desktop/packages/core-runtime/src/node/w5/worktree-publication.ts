import {
  capturedWorktreeKeysFor,
  worktreeRowFor,
} from './worktree-storage-keys';

/**
 * The worktree ID the desktop publishes to hosted services: telemetry sync,
 * shared plan and run sync, feedback, space notifications and desktop
 * inventory documents (D5 in docs/planning/2026-10-25-worktree-uuid-identity).
 *
 * Every emission of a worktree ID to a hosted service resolves it here, once,
 * at the field that carries it, through the process-installed row source and
 * stat-fingerprinted cache described by worktree-storage-keys.
 *
 * For a row of the given workspace, the published ID is
 * `storageKey ?? uuid`, the same value as its storage key, so pre-existing
 * worktrees keep the identity hosted services already hold. Inside
 * `runWithCapturedWorktreeKeys`, a worktree publishes its captured storage
 * key, so cleanup after removal keeps the ID once the row is gone. Any other
 * ID that names no row, such as a special scope or a Cowork entry, publishes
 * as itself.
 */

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
 * projects many rows (desktop inventory documents) needs no lookup per row.
 */
export function worktreePublishedIdOfRow(row: {
  readonly uuid: string;
  readonly storageKey?: string;
}): string {
  return row.storageKey ?? row.uuid;
}
