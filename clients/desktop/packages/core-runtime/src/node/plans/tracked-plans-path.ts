import { join } from 'node:path';
import { worktreeStorageKey } from '../w5/worktree-storage-keys';

export function trackedPlansDirUnder(
  dataRoot: string,
  projectId: string,
): string {
  return join(dataRoot, 'workspaces', projectId, 'plans');
}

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
