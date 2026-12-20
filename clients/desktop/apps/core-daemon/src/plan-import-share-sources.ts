import { lstat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type * as WorktreeRepositories from '@canopy/code-graph/host/worktree-repositories';
import { isHostAbsolute } from '@canopy/core-platform/git-read/host';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { DaemonCloudAccountServices } from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  GIT_CONVENTIONAL_DEFAULT_BRANCHES,
  type GitRepositoryRead,
} from '@canopy/core-runtime/node/git/repository-reads';
import type {
  CorePlanImportSources,
  CorePlanShareSources,
} from '@canopy/core-runtime/node/plans/daemon-plan-reads';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  worktreeCheckoutName,
  worktreeCheckoutNameOfRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  presentMemberCheckoutDirName,
  readRecordedCheckouts,
  type ConfiguredMember,
} from '@canopy/core-runtime/node/workspace/member-checkouts';
import {
  readWorkspaceIndex,
  readWorktreeList,
} from '@canopy/core-runtime/node/workspace/read-formats';
import { worktreeCheckoutRootOfManifest } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import type { WorkspaceConfigFile } from '@canopy/core-runtime/node/workspace/workspace-config-types';
import {
  isBotProjectId,
  isCustomBotProject,
} from '@canopy/protocol/chat-targets';
import { SINGLE_REPO_USAGE_REPO_ID } from '@canopy/protocol/github-pr-state';
import type { SharedPlanRepositoryRef } from '@canopy/protocol/plans';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/protocol/ui-labels';

const WORKTREE_SENTINEL = '__worktree__';
const CANOPY_CLOUD_SERVER_ID = 'canopy-cloud';
const SAFE_REPO_SEGMENT = /^[a-zA-Z0-9._-]+$/;

interface GitReadPort {
  read(
    read: GitRepositoryRead,
    cwd: string,
    invocation: {
      readonly signal: AbortSignal;
      readonly environment:
        | Readonly<Record<string, string | undefined>>
        | undefined;
    },
  ): Promise<string>;
}

export interface DaemonPlanImportSourcesOptions {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly normalizer: WorkspaceConfigNormalizer;
  readonly guardCustomBotProjectEntry?: (
    projectId: string,
    targets?: readonly string[],
  ) => Promise<void>;
}

export interface DaemonPlanShareSourcesOptions {
  readonly dataRoot: string;
  readonly normalizer: WorkspaceConfigNormalizer;
  readonly git: GitReadPort;
  readonly gitTimeoutMs: number;
  readonly cloudAccount: DaemonCloudAccountServices;
  readonly apiPrefix: string;
}

async function loadRepositoryListing(): Promise<
  typeof WorktreeRepositories.listCodeGraphWorktreeRepositories
> {
  const loaded: typeof WorktreeRepositories & {
    default?: typeof WorktreeRepositories;
  } = await import('@canopy/code-graph/host/worktree-repositories');
  const list =
    loaded.listCodeGraphWorktreeRepositories ??
    loaded.default?.listCodeGraphWorktreeRepositories;
  if (!list) throw new Error('The code-graph repository listing is missing.');
  return list;
}

/**
 * Validate SCP-style git remotes (`git@host:owner/repo.git`) with separate
 * checks for user, host, and path, rejecting `?` and `#` delimiters.
 */
function isScpStyleRemote(value: string): boolean {
  if (value.includes('://')) return false;
  const atIndex = value.indexOf('@');
  if (atIndex <= 0) return false;
  const user = value.slice(0, atIndex);
  const afterAt = value.slice(atIndex + 1);
  const colonIndex = afterAt.indexOf(':');
  if (colonIndex <= 0) return false;
  const host = afterAt.slice(0, colonIndex);
  const repoPath = afterAt.slice(colonIndex + 1);
  return (
    /^[^:@/\s?#]+$/.test(user) &&
    /^[^:@/\s?#]+$/.test(host) &&
    /^[^?#\s]+$/.test(repoPath)
  );
}

function sanitizeScpStyleRemote(value: string): string | null {
  const [user] = value.split('@', 1);
  return user === 'git' ? value : null;
}

export function sanitizeSharedPlanRemoteUrl(
  remoteUrl: string | null,
): string | null {
  const trimmed = remoteUrl?.trim();
  if (!trimmed) return null;
  if (/^(?:\/|~\/|[a-zA-Z]:|\\\\)/.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol === 'file:' || !url.hostname) return null;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return isScpStyleRemote(trimmed) ? sanitizeScpStyleRemote(trimmed) : null;
  }
}

function firstTrimmedLine(value: string): string | null {
  const line = value.split(/\r?\n/, 1)[0]?.trim();
  return line && line.length > 0 ? line : null;
}

function assertSafeSegment(segment: string): void {
  if (
    segment.length === 0 ||
    segment === '.' ||
    segment === '..' ||
    !SAFE_REPO_SEGMENT.test(segment)
  ) {
    throw new Error('Invalid repository identifier.');
  }
}

function assertContained(parent: string, child: string): void {
  const rel = relative(parent, child);
  if (
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new Error('Path escapes worktree root.');
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function readWorkspaceDisplayName(
  workspacesRoot: string,
  workspaceId: string,
): Promise<string | undefined> {
  try {
    const file = await readNodeW5File(join(workspacesRoot, 'index.json'));
    const index = readWorkspaceIndex(file, () => undefined);
    if (index.authority !== 'ok') return undefined;
    const entry = index.entries.find(({ id }) => id === workspaceId);
    const name = entry?.name?.trim();
    return name && name.length > 0 ? name : undefined;
  } catch {
    return undefined;
  }
}

async function findWorktreeRow(
  workspacesRoot: string,
  projectId: string,
  worktreeId: string,
): Promise<
  { readonly displayName: string; readonly creation?: unknown } | undefined
> {
  try {
    const list = readWorktreeList(
      await readNodeW5File(join(workspacesRoot, projectId, 'worktrees.json')),
      projectId,
    );
    if (list.authority !== 'ok') return undefined;
    return list.worktrees.find(
      (row) => row.uuid === worktreeId || row.storageKey === worktreeId,
    );
  } catch {
    return undefined;
  }
}

export function createDaemonPlanImportSources(
  options: DaemonPlanImportSourcesOptions,
): CorePlanImportSources {
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const appWorkspacesRoot = join(options.dataRoot, 'app-workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  }).manifest();

  async function readConfig(
    workspaceId: string,
  ): Promise<WorkspaceConfigFile | null> {
    try {
      return options.normalizer.normalizeWorkspaceConfig(
        await manifests.read(workspaceId),
      ).config;
    } catch {
      return null;
    }
  }

  return {
    isHostAbsolute: (value) => isHostAbsolute(options.os, value),
    os: () => options.os,
    async resolveImportTarget({ projectId, worktreeId, repoId, relativePath }) {
      const isRootSentinel =
        repoId === WORKSPACE_ROOT_REPO_ID || repoId === WORKTREE_SENTINEL;
      if (!isRootSentinel) {
        assertSafeSegment(repoId);
      }

      if (isBotProjectId(projectId)) {
        const cwd = join(appWorkspacesRoot, projectId, 'home');
        const resolvedFilePath = resolve(cwd, relativePath);
        const sourceRepoId = isRootSentinel ? WORKSPACE_ROOT_REPO_ID : repoId;
        const guardEntry =
          isCustomBotProject(projectId) && options.guardCustomBotProjectEntry
            ? async (): Promise<void> => {
                await options.guardCustomBotProjectEntry?.(projectId, [
                  resolvedFilePath,
                ]);
              }
            : undefined;
        return {
          cwd,
          containmentRoot: cwd,
          resolvedFilePath,
          sourceRepoId,
          guardEntry,
        };
      }

      const config = await readConfig(projectId);
      const workspaceDir = join(workspacesRoot, projectId);
      const worktreeRow = await findWorktreeRow(
        workspacesRoot,
        projectId,
        worktreeId,
      );
      const checkoutName = worktreeRow
        ? worktreeCheckoutNameOfRow(worktreeRow)
        : worktreeCheckoutName(projectId, worktreeId);
      const worktreeRoot = join(
        workspaceDir,
        worktreeCheckoutRootOfManifest(config),
        checkoutName,
      );
      const isSingleRepoRoot =
        isRootSentinel ||
        (repoId === projectId && config?.type === 'single-repo');
      if (isSingleRepoRoot) {
        return {
          cwd: worktreeRoot,
          containmentRoot: worktreeRoot,
          resolvedFilePath: resolve(worktreeRoot, relativePath),
          sourceRepoId: WORKSPACE_ROOT_REPO_ID,
        };
      }

      // Multi-repo member import: only registered members in the workspace
      // manifest may be targeted, resolved under `<worktree>/repos/<dirName>`.
      if (config?.type !== 'multi-repo') {
        throw new Error('Unknown repository identifier.');
      }
      const configured: ConfiguredMember[] = config.repos.map((repo) => ({
        id: repo.id,
        repoPath: repo.repoPath ?? null,
      }));
      if (!configured.some((member) => member.id === repoId)) {
        throw new Error('Unknown repository identifier.');
      }
      const reposRoot = join(worktreeRoot, 'repos');
      const recorded = worktreeRow
        ? readRecordedCheckouts(worktreeRow.creation)
        : undefined;
      const memberDir = await presentMemberCheckoutDirName(
        configured,
        repoId,
        recorded,
        (dirName) => pathExists(join(reposRoot, dirName)),
      );
      assertSafeSegment(memberDir);
      const cwd = resolve(reposRoot, memberDir);
      assertContained(reposRoot, cwd);
      return {
        cwd,
        containmentRoot: worktreeRoot,
        resolvedFilePath: resolve(cwd, relativePath),
        sourceRepoId: repoId,
      };
    },
  };
}

export function createDaemonPlanShareSources(
  options: DaemonPlanShareSourcesOptions,
): CorePlanShareSources {
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const appWorkspacesRoot = join(options.dataRoot, 'app-workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  }).manifest();

  async function readConfig(
    workspaceId: string,
  ): Promise<WorkspaceConfigFile | null> {
    try {
      return options.normalizer.normalizeWorkspaceConfig(
        await manifests.read(workspaceId),
      ).config;
    } catch {
      return null;
    }
  }

  async function gitReadNullable(
    read: GitRepositoryRead,
    cwd: string,
  ): Promise<string | null> {
    try {
      return firstTrimmedLine(
        await options.git.read(read, cwd, {
          signal: AbortSignal.timeout(options.gitTimeoutMs),
          environment: undefined,
        }),
      );
    } catch {
      return null;
    }
  }

  async function readCurrentBranch(cwd: string): Promise<string | null> {
    const ref = await gitReadNullable({ kind: 'symbolic-head' }, cwd);
    if (!ref) return null;
    return ref.startsWith('refs/heads/')
      ? ref.slice('refs/heads/'.length)
      : ref;
  }

  async function readDefaultBranch(cwd: string): Promise<string | null> {
    const originHead = await gitReadNullable({ kind: 'origin-head' }, cwd);
    if (originHead) {
      return originHead.startsWith('refs/remotes/origin/')
        ? originHead.slice('refs/remotes/origin/'.length)
        : originHead;
    }
    for (const candidate of GIT_CONVENTIONAL_DEFAULT_BRANCHES) {
      const found = await gitReadNullable(
        { kind: 'origin-branch', branch: candidate },
        cwd,
      );
      if (found) return candidate;
    }
    return null;
  }

  async function snapshotEntry(entry: {
    readonly repoId: string;
    readonly repoName: string;
    readonly repoPath: string;
  }): Promise<SharedPlanRepositoryRef> {
    const [remoteUrl, branch, defaultBranch, commitSha] = await Promise.all([
      gitReadNullable({ kind: 'origin-url' }, entry.repoPath),
      readCurrentBranch(entry.repoPath),
      readDefaultBranch(entry.repoPath),
      gitReadNullable({ kind: 'head-commit' }, entry.repoPath),
    ]);
    return {
      repoId: entry.repoId,
      repoName: entry.repoName,
      remoteUrl: sanitizeSharedPlanRemoteUrl(remoteUrl),
      branch,
      commitSha,
      defaultBranch,
    };
  }

  async function isGitRepo(directory: string): Promise<boolean> {
    return (await gitReadNullable({ kind: 'git-dir' }, directory)) !== null;
  }

  return {
    cloudAccount: options.cloudAccount,
    apiPrefix: options.apiPrefix,
    serverId: CANOPY_CLOUD_SERVER_ID,
    logError: (message, category) => {
      process.stderr.write(
        `${JSON.stringify({
          level: 'warn',
          message,
          kind: typeof category === 'string' ? category : 'error',
        })}\n`,
      );
    },
    async buildRepositoryRefs({ projectId, worktreeId }) {
      if (isBotProjectId(projectId)) {
        const homePath = join(appWorkspacesRoot, projectId, 'home');
        return [
          await snapshotEntry({
            repoId: SINGLE_REPO_USAGE_REPO_ID,
            repoName: projectId,
            repoPath: homePath,
          }),
        ];
      }
      const [config, workspaceName, worktreeRow] = await Promise.all([
        readConfig(projectId),
        readWorkspaceDisplayName(workspacesRoot, projectId),
        findWorktreeRow(workspacesRoot, projectId, worktreeId),
      ]);
      const worktreeRoot = join(
        workspacesRoot,
        projectId,
        worktreeCheckoutRootOfManifest(config),
        worktreeRow
          ? worktreeCheckoutNameOfRow(worktreeRow)
          : worktreeCheckoutName(projectId, worktreeId),
      );
      if (config?.type === 'multi-repo') {
        try {
          const repoNameById = new Map(
            config.repos.map((repo) => [repo.id, repo.name]),
          );
          const listRepos = await loadRepositoryListing();
          const repos = await listRepos(
            worktreeRoot,
            { multiRepo: true, hasSourceRepo: !!config.sourceRepoPath },
            isGitRepo,
          );
          return await Promise.all(
            repos.map((repo) =>
              snapshotEntry({
                repoId: repo.repoId,
                repoName:
                  repo.repoId === WORKSPACE_ROOT_REPO_ID
                    ? WORKSPACE_ROOT_REPO_NAME
                    : (repoNameById.get(repo.repoId) ?? repo.repoId),
                repoPath: repo.rootPath,
              }),
            ),
          );
        } catch {
          return [];
        }
      }
      return [
        await snapshotEntry({
          repoId: SINGLE_REPO_USAGE_REPO_ID,
          repoName: workspaceName ?? config?.repos[0]?.name ?? projectId,
          repoPath: worktreeRoot,
        }),
      ];
    },
  };
}
