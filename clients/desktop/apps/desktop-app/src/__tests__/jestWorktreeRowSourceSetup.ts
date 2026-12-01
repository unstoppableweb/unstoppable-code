import { join } from 'node:path';
import { installWorktreeRowSource } from '@canopy/core-runtime/node/w5/worktree-storage-keys';

// Every process that resolves worktree keys installs a row source at startup
// (main, the daemon, the CLI). Tests get the same layout, resolved per lookup
// under `CANOPY_DATA_DIR`, so a worktree ID maps to its row's checkout name
// and storage key as it does in the app. Only the seam module loads here, so
// a suite's own module mocks still apply to everything else.
installWorktreeRowSource({
  worktreeListPath: (workspaceId) => {
    const dataDir = process.env.CANOPY_DATA_DIR?.trim();
    return dataDir
      ? join(dataDir, 'workspaces', workspaceId, 'worktrees.json')
      : undefined;
  },
});
