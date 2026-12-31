import { installWorktreeRowSource } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { getWorktreesFilePath } from './worktree-cli-reads';
import {
  readCliRecordFileSync,
  statCliRecordSync,
  type CliRecordDiskReads,
} from './cli-record-images';

export function installCanopyWorktreeRowSource(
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
