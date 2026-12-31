import {
  consumeW5Metadata,
  prepareW5Metadata,
} from './w5-metadata-preparation';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type {
  WorktreeData,
  WorkspaceConfigFile,
  WorktreeHealthCheckResponse,
  WorktreeHealthIssue,
} from '@canopy/desktop-shared/types';
import {
  resolveRecordedDiffCheckout,
  inspectWorktreeHealth,
  type WorktreeHealthSources,
  type WorktreeHealthWorkspace,
} from '@canopy/core-runtime/node/git';
import {
  getGitRequestContext,
  runWithGitRequestContext,
  withGitRequestContextEnv,
} from '@canopy/desktop-shared/node/git-request-context';
import { getEnhancedEnv } from '@canopy/execution-engine/pipelines/config-paths';
import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  type WorkerGitDiffGetParams,
} from '@canopy/protocol/canopy-core';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';
import { getDataDir } from './paths';
import { getResolvedGitExecutableForSpawn } from './git-executable';
import { resolveWorktreeCwd } from './resolve-worktree';
import {
  getWorkspaceManifestRepository,
  readWorkspaceWorktrees,
  readWorkspaceConfig,
} from './workspace-persistence';
import { getWorkspaceType } from './workspace-registry';
import { recordWorktreeHealth } from './worktree-repair';
import {
  listWorkspaceWorktreeRepoEntries,
  listWorkspaceWorktreeRepoEntriesFromConfig,
} from './worktree-repo-entries';

const GIT_HEALTH_TIMEOUT_MS = 5000;

async function runGitBounded(
  args: string[],
  cwd: string,
  beforeLaunch?: AbortSignal,
): Promise<string> {
  beforeLaunch?.throwIfAborted();
  const executable = await getResolvedGitExecutableForSpawn();
  beforeLaunch?.throwIfAborted();
  return await new Promise<string>((resolvePromise, reject) => {
    const child = execFile(
      executable,
      args,
      {
        cwd,
        env: withGitRequestContextEnv(
          getEnhancedEnv({ includeCanopySecrets: false, environment: false }),
        ),
        timeout: GIT_HEALTH_TIMEOUT_MS,
        windowsHide: true,
      },
      (error, stdout: string | Buffer, stderr: string | Buffer) => {
        if (error) {
          const stderrText =
            typeof stderr === 'string' ? stderr : stderr.toString('utf8');
          const message =
            error instanceof Error ? error.message : 'Git health check failed';
          reject(
            new Error(
              stderrText.trim() ? `${message}\n${stderrText.trim()}` : message,
            ),
          );
          return;
        }
        resolvePromise(
          typeof stdout === 'string' ? stdout : stdout.toString('utf8'),
        );
      },
    );
    void child;
  });
}

async function createBestEffortWorktree(
  projectId: string,
  worktreeId: string,
  healthIssue: WorktreeHealthIssue | null,
): Promise<WorktreeData> {
  const worktrees = await readWorkspaceWorktrees(projectId).catch(() => []);
  const existing = worktrees.find((worktree) => worktree.uuid === worktreeId);
  const base: WorktreeData = existing ?? {
    uuid: worktreeId,
    displayName: worktreeId,
    branchName: worktreeId,
    createdAt: new Date().toISOString(),
  };

  if (healthIssue) {
    return { ...base, healthIssue };
  }

  const next: WorktreeData = { ...base };
  delete next.healthIssue;
  delete next.splitRecoveryRequired;
  return next;
}

export function desktopWorktreeHealthSources(
  projectId: string,
  worktreeId: string,
  worktreePath: string,
  signal?: AbortSignal,
): WorktreeHealthSources {
  return {
    worktreePath,
    readWorkspace: async (): Promise<WorktreeHealthWorkspace> => {
      const config = await readWorkspaceConfig(projectId);
      return {
        type: config.type,
        repos: config.repos,
        hasSourceRepository: Boolean(config.sourceRepoPath),
      };
    },
    listRepositoryEntries: () =>
      listWorkspaceWorktreeRepoEntries(projectId, worktreePath, signal),
    readWorktreeRow: async () =>
      (
        await readWorkspaceWorktrees(projectId, {
          persistRemovalCleanup: false,
        })
      ).find((worktree) => worktree.uuid === worktreeId),
    stat: (path) => stat(path),
    lstat: (path) => lstat(path),
    readText: (path) => readFile(path, 'utf8'),
    confirmWorkTree: (path) =>
      runGitBounded(['rev-parse', '--is-inside-work-tree'], path, signal),
    now: () => new Date(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordedPath(value: unknown): boolean {
  return (
    typeof value !== 'string' ||
    (value !== '' && isAbsolute(value) && !value.includes('\0'))
  );
}

function recordedRepo(repo: unknown): boolean {
  return (
    isRecord(repo) &&
    typeof repo.id === 'string' &&
    repo.id.length <= 512 &&
    /^[a-z0-9][a-z0-9-]*$/.test(repo.id) &&
    typeof repo.name === 'string' &&
    typeof repo.repoPath === 'string' &&
    recordedPath(repo.repoPath)
  );
}

export async function workspaceManifestReadable(
  workspaceId: string,
): Promise<boolean> {
  const read = await getWorkspaceManifestRepository().read(workspaceId);
  if (read.authority !== 'ok') return false;
  const manifest = read.document;
  const declared =
    manifest.type === undefined
      ? typeof manifest.repoPath === 'string'
        ? 'single-repo'
        : 'multi-repo'
      : manifest.type;
  return (
    declared === getWorkspaceType(workspaceId) &&
    (manifest.workspaceId === undefined ||
      manifest.workspaceId === workspaceId) &&
    (manifest.targetId === undefined ||
      manifest.targetId === CANOPY_IN_PROCESS_WORKER_TARGET_ID) &&
    manifest.authorityId === undefined &&
    classifyPersistedWorkspaceOwner(manifest.owner).kind !== 'malformed' &&
    recordedPath(manifest.repoPath) &&
    recordedPath(manifest.sourceRepoPath) &&
    (manifest.repos === undefined ||
      (Array.isArray(manifest.repos) && manifest.repos.every(recordedRepo)))
  );
}

export async function diffScopeAdmitted(
  params: WorkerGitDiffGetParams,
  repoPath: string,
  context: CanopyHandlerContext,
): Promise<boolean> {
  if (!(await workspaceManifestReadable(params.scope.workspaceId ?? '')))
    return false;
  const resolved = await resolveRecordedDiffCheckout(
    {
      dataRoot: await realpath(getDataDir()),
      authorityId: context.caller.authorityId,
      recordsTargetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
    },
    params.scope,
    params.repoId,
  );
  return (
    resolved !== null &&
    (await realpath(resolved)) === (await realpath(repoPath))
  );
}

export async function validateWorktreeHealth(
  projectId: string,
  worktreeId: string,
): Promise<WorktreeHealthIssue | null> {
  return inspectWorktreeHealth(
    desktopWorktreeHealthSources(
      projectId,
      worktreeId,
      resolveWorktreeCwd(projectId, worktreeId),
    ),
  );
}

export function validateWorktreeHealthForStats(
  projectId: string,
  worktreeId: string,
): Promise<WorktreeHealthIssue | null> {
  return runWithGitRequestContext(
    {
      source: 'worktree-health',
      requestId: getGitRequestContext()?.requestId ?? randomUUID(),
    },
    () => validateWorktreeHealthForStatsInContext(projectId, worktreeId),
  );
}

async function validateWorktreeHealthForStatsInContext(
  projectId: string,
  worktreeId: string,
): Promise<WorktreeHealthIssue | null> {
  const metadata = await prepareW5Metadata({
    kind: 'targeted',
    workspaceId: projectId,
  });
  if (metadata.status === 'fallback')
    return validateWorktreeHealth(projectId, worktreeId);
  const worktreePath = resolveWorktreeCwd(projectId, worktreeId);
  const sources = desktopWorktreeHealthSources(
    projectId,
    worktreeId,
    worktreePath,
  );
  const readConfig = async (): Promise<WorkspaceConfigFile> =>
    (await consumeW5Metadata(metadata.manifest(projectId))).config;
  try {
    return await inspectWorktreeHealth({
      ...sources,
      readWorkspace: async () => {
        const config = await readConfig();
        return {
          type: config.type,
          repos: config.repos,
          hasSourceRepository: Boolean(config.sourceRepoPath),
        };
      },
      listRepositoryEntries: async () => {
        const config = await readConfig().catch((): WorkspaceConfigFile => ({
          version: 1,
          type: 'multi-repo',
          repos: [],
        }));
        return listWorkspaceWorktreeRepoEntriesFromConfig(worktreePath, config);
      },
      readWorktreeRow: async () =>
        (await consumeW5Metadata(metadata.worktrees(projectId))).worktrees.find(
          (row) => row.uuid === worktreeId,
        ),
    });
  } finally {
    await metadata.join();
    metadata.close();
  }
}

export async function completeWorktreeHealthCheck(
  projectId: string,
  worktreeId: string,
  issue: WorktreeHealthIssue | null,
): Promise<WorktreeHealthCheckResponse> {
  const recorded = await recordWorktreeHealth({
    source: 'health-check',
    workspaceId: projectId,
    worktreeId,
    issue,
  });
  const worktree =
    recorded.worktree ??
    (await createBestEffortWorktree(projectId, worktreeId, issue));
  return issue
    ? { healthy: false, worktree, issue }
    : { healthy: true, worktree };
}

export async function retryWorktreeHealthCheck(
  projectId: string,
  worktreeId: string,
): Promise<WorktreeHealthCheckResponse> {
  return completeWorktreeHealthCheck(
    projectId,
    worktreeId,
    await validateWorktreeHealth(projectId, worktreeId),
  );
}
