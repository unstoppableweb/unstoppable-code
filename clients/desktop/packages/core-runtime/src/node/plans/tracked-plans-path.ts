import { join } from 'node:path';
import { worktreeStorageKey } from '../w5/worktree-storage-keys';

/**
 * Where a project's tracked-plans files live under a data root (CAN-9910).
 * The daemon writes them; Electron main and the CLI only read, list, bundle
 * or copy them, and resolve their paths here rather than through main's own
 * resolvers of the daemon-owned row.
 */
export function trackedPlansDirUnder(
  dataRoot: string,
  projectId: string,
): string {
  return join(dataRoot, 'workspaces', projectId, 'plans');
}

/** A worktree's tracked-plans file under a data root, by its storage key. */
export function trackedPlansFileUnder(
  dataRoot: string,
  projectId: string,
  worktreeId: string,
): string {
  return join(
    trackedPlansDirUnder(dataRoot, projectId),
    `${worktreeStorageKey(projectId, worktreeId)}.json`,
  );
}
