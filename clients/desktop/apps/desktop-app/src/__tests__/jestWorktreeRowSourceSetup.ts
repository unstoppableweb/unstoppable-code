import { join } from 'node:path';
import { installWorktreeRowSource } from '@canopy/core-runtime/node/w5/worktree-storage-keys';

installWorktreeRowSource({
  worktreeListPath: (workspaceId) => {
    const dataDir = process.env.CANOPY_DATA_DIR?.trim();
    return dataDir
      ? join(dataDir, 'workspaces', workspaceId, 'worktrees.json')
      : undefined;
  },
});
