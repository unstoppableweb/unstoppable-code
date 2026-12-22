import { access, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import {
  GIT_CONVENTIONAL_DEFAULT_BRANCHES,
  isWorkerGitFactRef,
  type GitRepositoryReader,
} from '@canopy/core-runtime/node/git';
import {
  createCoreWorkspaceExistingWorktreeJoinOptionsModule,
  type ExistingWorktreeCheckoutChangeStatus,
} from '@canopy/core-runtime/node/workspace/existing-worktree-join-options';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';

export interface DaemonExistingWorktreeJoinOptionsModuleOptions {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly normalizer: Pick<
    WorkspaceConfigNormalizer,
    'normalizeWorkspaceConfig'
  >;
  readonly git: Pick<GitRepositoryReader, 'read'>;
  readonly gitProbeTimeoutMs: number;
  readonly listActiveChatWorktreeKeys?: (
    signal?: AbortSignal,
  ) => Promise<ReadonlySet<string>>;
}

async function countCommittedArchivedContainersForWorkspace(
  dataRoot: string,
  workspaceId: string,
): Promise<number> {
  const dir = join(dataRoot, 'workspaces', workspaceId, 'archived-containers');
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      await access(join(dir, entry.name, 'container.json'));
      count += 1;
    } catch {
      // Uncommitted or absent manifest; skip.
    }
  }
  return count;
}

function withProbeTimeout(
  timeoutMs: number,
  signal: AbortSignal | undefined,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

/**
 * Composes `core.workspace.existingWorktreeJoinOptions.list` on `core-daemon`
 * (CAN-9912).
 *
 * Strictly read-only: uses W5 workspace/worktree records, pipeline execution
 * summaries, and the daemon's trusted `GitRepositoryReader` for origin URL,
 * current branch, uncommitted working-tree changes, and commits-ahead checks.
 */
export function createDaemonExistingWorktreeJoinOptionsModule(
  options: DaemonExistingWorktreeJoinOptionsModuleOptions,
): RuntimeModule {
  const executionsDir = join(options.dataRoot, 'pipeline-executions');

  async function gitReadOrNull(
    read: Parameters<GitRepositoryReader['read']>[0],
    cwd: string,
    signal: AbortSignal | undefined,
  ): Promise<string | null> {
    try {
      return await options.git.read(read, cwd, {
        signal: withProbeTimeout(options.gitProbeTimeoutMs, signal),
        environment: undefined,
      });
    } catch {
      return null;
    }
  }

  async function readBranchName(
    checkoutPath: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const symbolic = await gitReadOrNull(
      { kind: 'symbolic-head' },
      checkoutPath,
      signal,
    );
    const trimmed = symbolic?.trim();
    if (trimmed) {
      return trimmed.startsWith('refs/heads/')
        ? trimmed.slice('refs/heads/'.length)
        : trimmed;
    }
    const headCommit = await gitReadOrNull(
      { kind: 'head-commit' },
      checkoutPath,
      signal,
    );
    if (headCommit?.trim()) {
      return 'HEAD';
    }
    return 'unknown';
  }

  async function hasUncommittedChanges(
    checkoutPath: string,
    headCommit: string | null,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const [untracked, unmerged] = await Promise.all([
      gitReadOrNull({ kind: 'untracked-files' }, checkoutPath, signal),
      gitReadOrNull({ kind: 'unmerged-files' }, checkoutPath, signal),
    ]);
    if (
      (untracked !== null && untracked.length > 0) ||
      (unmerged !== null && unmerged.length > 0)
    ) {
      return true;
    }
    if (!headCommit) return false;
    const diffNameStatus = await gitReadOrNull(
      {
        kind: 'diff-name-status',
        range: { kind: 'worktree', base: 'HEAD' },
      },
      checkoutPath,
      signal,
    );
    return diffNameStatus !== null && diffNameStatus.length > 0;
  }

  async function resolveExistingBranchRef(
    checkoutPath: string,
    branchName: string,
    signal: AbortSignal | undefined,
  ): Promise<string | null> {
    const remoteRef = `refs/remotes/origin/${branchName}`;
    if (
      isWorkerGitFactRef(remoteRef) &&
      (await gitReadOrNull(
        { kind: 'ref-object', ref: remoteRef, isolated: true },
        checkoutPath,
        signal,
      )) !== null
    ) {
      return remoteRef;
    }
    const localRef = `refs/heads/${branchName}`;
    if (
      isWorkerGitFactRef(localRef) &&
      (await gitReadOrNull(
        { kind: 'ref-object', ref: localRef, isolated: true },
        checkoutPath,
        signal,
      )) !== null
    ) {
      return localRef;
    }
    return null;
  }

  async function resolveComparisonBaseRef(
    checkoutPath: string,
    baseBranch: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<string | null> {
    if (baseBranch) {
      const explicit = await resolveExistingBranchRef(
        checkoutPath,
        baseBranch,
        signal,
      );
      if (explicit) return explicit;
    }
    const originHead = await gitReadOrNull(
      { kind: 'origin-head', isolated: true },
      checkoutPath,
      signal,
    );
    const trimmedOriginHead = originHead?.trim();
    if (trimmedOriginHead?.startsWith('refs/remotes/origin/')) {
      const defaultBranch = trimmedOriginHead.slice(
        'refs/remotes/origin/'.length,
      );
      const resolved = await resolveExistingBranchRef(
        checkoutPath,
        defaultBranch,
        signal,
      );
      if (resolved) return resolved;
    }
    for (const candidate of GIT_CONVENTIONAL_DEFAULT_BRANCHES) {
      const found = await gitReadOrNull(
        { kind: 'origin-branch', branch: candidate, isolated: true },
        checkoutPath,
        signal,
      );
      if (found?.trim()) {
        return `refs/remotes/origin/${candidate}`;
      }
    }
    return null;
  }

  async function hasCommitsAhead(
    checkoutPath: string,
    headCommit: string | null,
    baseBranch: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    if (!headCommit) return false;
    const baseRef = await resolveComparisonBaseRef(
      checkoutPath,
      baseBranch,
      signal,
    );
    if (!baseRef || !isWorkerGitFactRef(baseRef)) return false;
    const mergeBase = (
      await gitReadOrNull(
        { kind: 'merge-base', ref: baseRef, isolated: true },
        checkoutPath,
        signal,
      )
    )?.trim();
    if (!mergeBase) return false;
    return mergeBase !== headCommit;
  }

  async function readCheckoutChangeStatus(
    checkoutPath: string,
    baseBranch: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<ExistingWorktreeCheckoutChangeStatus> {
    const [branch, headCommitRaw] = await Promise.all([
      readBranchName(checkoutPath, signal),
      gitReadOrNull({ kind: 'head-commit' }, checkoutPath, signal),
    ]);
    const headCommit = headCommitRaw?.trim() || null;
    const [uncommitted, ahead] = await Promise.all([
      hasUncommittedChanges(checkoutPath, headCommit, signal),
      hasCommitsAhead(checkoutPath, headCommit, baseBranch, signal),
    ]);
    return { branch, hasChanges: uncommitted || ahead };
  }

  return createCoreWorkspaceExistingWorktreeJoinOptionsModule({
    dataRoot: options.dataRoot,
    pathFlavor: options.os === 'win32' ? 'win32' : 'posix',
    normalizer: options.normalizer,
    countArchivedContainers: (workspaceId) =>
      countCommittedArchivedContainersForWorkspace(
        options.dataRoot,
        workspaceId,
      ),
    readOriginUrl: async (repoPath, signal) => {
      const output = await gitReadOrNull(
        { kind: 'origin-url' },
        repoPath,
        signal,
      );
      const line = output?.split('\n')[0];
      return line?.trim() || null;
    },
    readCheckoutChangeStatus,
    listRunningPipelineWorktreeKeys: async (signal) => {
      const keys = new Set<string>();
      let entries;
      try {
        entries = await readdir(executionsDir, { withFileTypes: true });
      } catch {
        return keys;
      }
      for (const entry of entries) {
        if (signal?.aborted) break;
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(
            await readFile(join(executionsDir, entry.name), 'utf8'),
          );
        } catch {
          continue;
        }
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          !Array.isArray(parsed) &&
          Reflect.get(parsed, 'status') === 'running'
        ) {
          const projectId: unknown = Reflect.get(parsed, 'project_id');
          const worktreeId: unknown = Reflect.get(parsed, 'worktree_id');
          if (typeof projectId === 'string' && typeof worktreeId === 'string') {
            keys.add(`${projectId}/${worktreeId}`);
          }
        }
      }
      return keys;
    },
    ...(options.listActiveChatWorktreeKeys
      ? { listActiveChatWorktreeKeys: options.listActiveChatWorktreeKeys }
      : {}),
  });
}
