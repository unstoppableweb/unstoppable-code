import { join } from 'node:path';
import { worktreeStorageKey } from '../w5/worktree-storage-keys';

export function detectedPlansDirUnder(
  dataRoot: string,
  projectId: string,
): string {
  return join(dataRoot, 'workspaces', projectId, 'detected-plans');
}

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
