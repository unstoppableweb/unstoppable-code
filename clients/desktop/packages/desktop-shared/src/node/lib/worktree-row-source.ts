import { installWorktreeRowSource } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { getWorktreesFilePath } from './worktree-cli-reads';
import {
  readCliRecordFileSync,
  statCliRecordSync,
  type CliRecordDiskReads,
} from './cli-record-images';

/**
 * Points this process's worktree key seams at the lists under
 * `getCanopyDataDir()`, resolved on each lookup. The CLI and the detached
 * `create-worktree` action call this before their first worktree read.
 * Given the CLI's disk reads, a list inside a CLI read over a daemon capture
 * is its image (CAN-8359); elsewhere lists are read from disk.
 */
export function installCanopyWorktreeRowSource(
  /** The CLI's disk reads; with them, lists in a CLI read scope are its images. */
  disk?: CliRecordDiskReads,
): () => void {
  return installWorktreeRowSource({
    worktreeListPath: (workspaceId) => getWorktreesFilePath(workspaceId),
    ...(disk && {
      statSync: (path) => statCliRecordSync(path, disk),
      readFileSync: (path) => readCliRecordFileSync(path, disk),
    }),
  });
}
