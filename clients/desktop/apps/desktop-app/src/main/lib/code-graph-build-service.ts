import { getCodeGraphWorktreeLifecycle } from '@canopy/desktop-shared/node/code-graph/lifecycle';
import {
  getWorktreeCodeGraphDbPath,
  getWorktreeCodeGraphDir,
} from '@canopy/desktop-shared/node/code-graph/worktree-paths';
import { getBundledCodeGraphDir } from '@canopy/execution-engine/pipelines/config-paths';
import type { CodeGraphBuildOptions } from '@canopy/desktop-shared/types/code-graph';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/desktop-shared/types';
import { createCodeGraphWorktreeBuildService } from '@canopy/code-graph/host/worktree-build-service';
import { createCodeGraphGenerationReporter } from '@canopy/core-runtime/node/code-graph';
import type { CodeGraphWorkerBuildResponse } from '../code-graph/build-runner';
import { beginCodeGraphWorkerBuild } from '../code-graph/build-runner';
import { runCodeGraphWorkerFingerprint } from '../code-graph/fingerprint-runner';
import { copyCompatibleCodeGraphBaseForSeed } from './code-graph-base-store';
import type { CodeGraphBuildReason } from './code-graph-scheduler';
import {
  clearCodeGraphWorktreeFingerprintCache,
  readCodeGraphWorktreeCompletion,
} from './code-graph-worktree-fingerprint';
import { recordCodeGraphGenerationReport } from './code-graph-generation-report';
import {
  CODE_GRAPH_UNAVAILABLE_MESSAGE,
  isCodeGraphAvailableForWorkspace,
} from './code-graph-availability';
import {
  clearCodeGraphFirstRequest,
  codeGraphFirstRequestedAt,
  noteCodeGraphFirstRequest,
} from './code-graph-build-diagnostics';
import { resolveWorktreeCwd } from './resolve-worktree';
import { readWorkspaceIndexEntry } from './sidebar-items';
import { readWorkspaceConfig } from './workspace-persistence';
import { resolveWorktreeCodeGraphRepositories } from './worktree-repo-entries';

export { worktreeQueuePriority } from '@canopy/code-graph/host/worktree-build-service';

function canonicalSourceByRepoId(
  config: Awaited<ReturnType<typeof readWorkspaceConfig>>,
): Map<string, string> {
  const result = new Map<string, string>();
  if (config.type === 'single-repo' && config.repoPath) {
    result.set(WORKSPACE_ROOT_REPO_ID, config.repoPath);
  }
  if (config.type === 'multi-repo') {
    if (config.sourceRepoPath) {
      result.set(WORKSPACE_ROOT_REPO_ID, config.sourceRepoPath);
    }
    for (const repository of config.repos) {
      result.set(repository.id, repository.repoPath);
    }
  }
  return result;
}

const service = createCodeGraphWorktreeBuildService({
  isAvailable: (workspaceId) => isCodeGraphAvailableForWorkspace(workspaceId),
  unavailableMessage: CODE_GRAPH_UNAVAILABLE_MESSAGE,
  worktreeGraphDir: (workspaceId, worktreeId) =>
    getWorktreeCodeGraphDir(workspaceId, worktreeId),
  worktreeDbPath: (workspaceId, worktreeId) =>
    getWorktreeCodeGraphDbPath(workspaceId, worktreeId),
  resourcesDir: () => getBundledCodeGraphDir(),
  worktreeRoot: (workspaceId, worktreeId) =>
    resolveWorktreeCwd(workspaceId, worktreeId),
  repositories: (workspaceId, _worktreeId, worktreeRootPath) =>
    resolveWorktreeCodeGraphRepositories(workspaceId, worktreeRootPath),
  workspaceLabel: async (workspaceId) =>
    (await readWorkspaceIndexEntry(workspaceId))?.name ?? null,
  seeds: {
    canonicalSources: async (workspaceId) =>
      canonicalSourceByRepoId(await readWorkspaceConfig(workspaceId)),
    copy: (input) => copyCompatibleCodeGraphBaseForSeed(input),
  },
  beginBuild: (key, request, scheduling) =>
    beginCodeGraphWorkerBuild(key, request, scheduling),
  fingerprint: (key, repositories, options) =>
    runCodeGraphWorkerFingerprint(key, repositories, options),
  readCompletion: (dbPath, key) => readCodeGraphWorktreeCompletion(dbPath, key),
  clearFingerprintCache: (dbPath) =>
    clearCodeGraphWorktreeFingerprintCache(dbPath),
  withWorktreeClosed: (workspaceId, worktreeId, operation) =>
    getCodeGraphWorktreeLifecycle().withWorktreeClosed(
      workspaceId,
      worktreeId,
      operation,
    ),
  scheduleFollowup: (projectId, worktreeId) => {
    void import('./code-graph-scheduler')
      .then(({ scheduleCodeGraphFollowupBuild }) =>
        scheduleCodeGraphFollowupBuild({ projectId, worktreeId }),
      )
      .catch(() => undefined);
  },
  firstRequests: {
    note: (key, requestedAt) => noteCodeGraphFirstRequest(key, requestedAt),
    clear: (key) => clearCodeGraphFirstRequest(key),
    at: (key) => codeGraphFirstRequestedAt(key),
  },
  observe: ({ projectId, worktreeId, trigger }) =>
    createCodeGraphGenerationReporter(trigger, (report) =>
      recordCodeGraphGenerationReport({ projectId, worktreeId, report }),
    ),
});

export function runWorktreeCodeGraphBuild(input: {
  projectId: string;
  worktreeId: string;
  reason: CodeGraphBuildReason | 'tool-request' | 'manual';
  options?: CodeGraphBuildOptions;
  observedFingerprint?: string;
  observedFingerprintMs?: number;
  signal?: AbortSignal;
  onQueued?: () => void;
}): Promise<CodeGraphWorkerBuildResponse> {
  return service.run(input);
}
