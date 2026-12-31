import { join } from 'node:path';
import { w5CommitLogLocation } from '@canopy/core-runtime/node/w5/commit-log/data-root';
import { installWorktreeRowSource } from '@canopy/core-runtime/node/w5/worktree-storage-keys';

/**
 * Points this process's worktree key seams at the lists under the W5 root
 * (`<dataRoot>/workspaces/<workspaceId>/worktrees.json`, the capture layout),
 * whether or not the optional W5 host runs. Returns the uninstall handle.
 */
export function installDaemonWorktreeRowSource(dataRoot: string): () => void {
  const { root } = w5CommitLogLocation(dataRoot);
  return installWorktreeRowSource({
    worktreeListPath: (workspaceId) =>
      join(root, workspaceId, 'worktrees.json'),
  });
}
