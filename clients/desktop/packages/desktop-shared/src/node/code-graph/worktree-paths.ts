import * as path from 'node:path';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';

export function getWorktreeCodeGraphDir(
  workspaceId: string,
  worktreeId: string,
): string {
  return path.join(
    getCanopyDataDir(),
    'workspaces',
    workspaceId,
    'worktree-data',
    worktreeStorageKey(workspaceId, worktreeId),
    'code-graph',
  );
}

export function getWorktreeCodeGraphDbPath(
  workspaceId: string,
  worktreeId: string,
): string {
  return path.join(
    getWorktreeCodeGraphDir(workspaceId, worktreeId),
    'graph.db',
  );
}
