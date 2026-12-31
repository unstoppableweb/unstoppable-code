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
