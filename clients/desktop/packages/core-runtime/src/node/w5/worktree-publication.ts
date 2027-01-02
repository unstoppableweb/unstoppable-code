import {
  capturedWorktreeKeysFor,
  worktreeRowFor,
} from './worktree-storage-keys';

export function worktreePublishedId(
  workspaceId: string,
  worktreeId: string,
): string {
  const captured = capturedWorktreeKeysFor(workspaceId, worktreeId);
  if (captured) return captured.storageKey;
  const row = worktreeRowFor(workspaceId, worktreeId);
  return row ? worktreePublishedIdOfRow(row) : worktreeId;
}

export function worktreePublishedIdOfRow(row: {
  readonly uuid: string;
  readonly storageKey?: string;
}): string {
  return row.storageKey ?? row.uuid;
}
