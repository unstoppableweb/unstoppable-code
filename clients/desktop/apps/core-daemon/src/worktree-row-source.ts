import { join } from 'node:path';
import { w5CommitLogLocation } from '@canopy/core-runtime/node/w5/commit-log/data-root';
import { installWorktreeRowSource } from '@canopy/core-runtime/node/w5/worktree-storage-keys';

export function installDaemonWorktreeRowSource(dataRoot: string): () => void {
  const { root } = w5CommitLogLocation(dataRoot);
  return installWorktreeRowSource({
    worktreeListPath: (workspaceId) =>
      join(root, workspaceId, 'worktrees.json'),
  });
}
