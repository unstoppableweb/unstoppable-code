import { join } from 'node:path';
import { worktreeStorageKey } from '../w5/worktree-storage-keys';

/**
 * Where a project's detected-plans files live under a data root (CAN-4494).
 * The daemon writes and clears them; Electron main only reads them, and
 * resolves their paths here rather than through main's own resolvers of the
 * daemon-owned row.
 */
export function detectedPlansDirUnder(
  dataRoot: string,
  projectId: string,
): string {
  return join(dataRoot, 'workspaces', projectId, 'detected-plans');
}

/** A worktree's detected-plans file under a data root, by its storage key. */
export function detectedPlansFileUnder(
  dataRoot: string,
  projectId: string,
  worktreeId: string,
): string {
  return join(
    detectedPlansDirUnder(dataRoot, projectId),
    `${worktreeStorageKey(projectId, worktreeId)}.json`,
  );
}
