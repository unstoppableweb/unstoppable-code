import { installWorktreeRowSource } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { getWorktreesFilePath } from './worktree-cli-reads';

/**
 * Points this process's worktree key seams at the lists under
 * `getCanopyDataDir()`, resolved on each lookup. The CLI and the detached
 * `create-worktree` action call this before their first worktree read.
 */
export function installCanopyWorktreeRowSource(): () => void {
  return installWorktreeRowSource({
    worktreeListPath: (workspaceId) => getWorktreesFilePath(workspaceId),
  });
}
