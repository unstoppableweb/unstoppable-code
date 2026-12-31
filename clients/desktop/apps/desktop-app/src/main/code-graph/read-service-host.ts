import { existsSync } from 'node:fs';
import { createCodeGraphReadService } from '@canopy/code-graph/host/read-service';
import { createCodeGraphReadServiceWorker } from '@canopy/code-graph/host/read-worker';
import { getWorktreeCodeGraphDbPath } from '@canopy/desktop-shared/node/code-graph/worktree-paths';
import { getBundledCodeGraphDir } from '@canopy/execution-engine/pipelines/config-paths';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { listWorkspaceWorktreeRepoEntries } from '../lib/worktree-repo-entries';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/desktop-shared/types';
import { worktreeCodeGraphBuildState } from './daemon-code-graph-build-status-host';
import { runCodeGraphWorkerRead } from './read-runner';

// Composes the worker's code-graph read service for this process: worktree
// graphs under the desktop data directory, read on the desktop read hosts,
// with source build state from the daemon that builds them (CAN-9905). Workspace base
// summaries are the daemon's alone (CAN-5621); this service refuses them.

const readService = createCodeGraphReadService({
  scheduler: { run: (input) => runCodeGraphWorkerRead(input) },
  dbPath: ({ workspaceId, worktreeId }) =>
    getWorktreeCodeGraphDbPath(workspaceId, worktreeId),
  hasGraph: ({ workspaceId, worktreeId }) =>
    existsSync(getWorktreeCodeGraphDbPath(workspaceId, worktreeId)),
  buildState: ({ workspaceId, worktreeId }) =>
    worktreeCodeGraphBuildState(workspaceId, worktreeId),
  worktreeRoot: ({ workspaceId, worktreeId }) =>
    resolveWorktreeCwd(workspaceId, worktreeId),
  // The tools' repository set: a worktree that lists no repositories is read
  // as its one root repository.
  repositories: async ({ workspaceId, worktreeId }) => {
    const worktreePath = resolveWorktreeCwd(workspaceId, worktreeId);
    const entries = await listWorkspaceWorktreeRepoEntries(
      workspaceId,
      worktreePath,
    );
    return entries.length === 0
      ? [{ repoId: WORKSPACE_ROOT_REPO_ID, rootPath: worktreePath }]
      : entries.map((entry) => ({
          repoId: entry.repoId,
          rootPath: entry.repoPath,
        }));
  },
  resourcesDir: () => getBundledCodeGraphDir(),
  now: () => new Date(),
});

export const desktopCodeGraphReadWorker =
  createCodeGraphReadServiceWorker(readService);
