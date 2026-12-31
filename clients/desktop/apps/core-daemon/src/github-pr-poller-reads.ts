import { basename, join } from 'node:path';
import { githubRepositoryOfRemote } from '@canopy/core-runtime/node/github/daemon-pull-request-host';
import type { RepoRefreshTarget } from '@canopy/core-runtime/node/github/pr-poller-refresh';
import {
  getProjectRepoStorageKey,
  getWorkspaceRepoStorageKey,
  getWorkspaceRootRepoStorageKey,
} from '@canopy/core-runtime/node/github/pr-state/hook-state';
import type { RefreshLedgerStore } from '@canopy/core-runtime/node/github/refresh-ledger-store';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import {
  createW5RecordImageReaders,
  w5WorktreesImagePath,
} from '@canopy/core-runtime/node/w5/record-image-repositories';
import { worktreeCheckoutNameOfRow } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  readWorktreeList,
  type WorkspaceWorktreeReadRow,
} from '@canopy/core-runtime/node/workspace/read-formats';
import { worktreeCheckoutRootOfManifest } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import { CorePullRequestWorktreeStatusSchema } from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { DaemonPrPollerHost } from './github-pr-poller';
import {
  createDaemonGitHubWorktreeStatusHost,
  isDirectory,
  type DaemonGitHubWorktreeStatusOptions,
} from './github-worktree-status';

const GIT_READ_TIMEOUT_MS = 30_000;

export type DaemonPrPollerReads = Pick<
  DaemonPrPollerHost,
  | 'ledger'
  | 'isReadAvailable'
  | 'withGitRead'
  | 'resolveTargets'
  | 'isMultiRepo'
  | 'currentBranch'
  | 'resolveRemote'
  | 'readPausedHookKeys'
  | 'readRefreshLedgerEntry'
  | 'removeRefreshLedgerEntry'
  | 'readLastKnownPrStatus'
>;

export type DaemonPrPollerReadsOptions = Pick<
  DaemonGitHubWorktreeStatusOptions,
  'dataRoot' | 'normalizer' | 'listRepoEntries' | 'readGit'
> & {
  readonly ledger: RefreshLedgerStore;
};

function unreadable(what: string): Error {
  return new Error(`The ${what} could not be read.`);
}

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  );
}

export function createDaemonPrPollerReads(
  options: DaemonPrPollerReadsOptions,
): DaemonPrPollerReads {
  const { ledger } = options;
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  }).manifest();
  const git = createDaemonGitHubWorktreeStatusHost({
    dataRoot: options.dataRoot,
    normalizer: options.normalizer,
    listRepoEntries: options.listRepoEntries,
    readGit: options.readGit,
    prTrackingReader: () => undefined,
  });
  const multiRepoProjects = new Set<string>();

  async function readRow(
    projectId: string,
    worktreeId: string,
  ): Promise<WorkspaceWorktreeReadRow | null> {
    const list = readWorktreeList(
      await readNodeW5File(w5WorktreesImagePath(workspacesRoot, projectId)),
      projectId,
    );
    if (list.authority === 'absent') return null;
    if (list.authority === 'unreadable') throw unreadable('worktree list');
    const row = list.worktrees.find((entry) => entry.uuid === worktreeId);
    if (!row && !list.complete) throw unreadable('worktree list');
    return row ?? null;
  }

  async function readProject(projectId: string): Promise<{
    readonly type: 'single-repo' | 'multi-repo' | 'cowork';
    readonly document: Record<string, unknown>;
  }> {
    const manifest = await manifests.read(projectId);
    if (manifest.authority !== 'ok') throw unreadable('project settings');
    const { type } =
      options.normalizer.normalizeWorkspaceConfig(manifest).config;
    return {
      type: type === 'multi-repo' || type === 'cowork' ? type : 'single-repo',
      document: manifest.document,
    };
  }

  async function readCheckout(
    projectId: string,
    worktreeId: string,
  ): Promise<{
    readonly type: 'single-repo' | 'multi-repo';
    readonly path: string;
  } | null> {
    if (isBotProjectId(projectId)) return null;
    const row = await readRow(projectId, worktreeId);
    if (!row || row.setupPhase === 'git-pending') return null;
    const { type, document } = await readProject(projectId);
    if (type === 'cowork') return null;
    const path = join(
      workspacesRoot,
      projectId,
      worktreeCheckoutRootOfManifest(document),
      worktreeCheckoutNameOfRow(row),
    );
    return (await isDirectory(path)) ? { type, path } : null;
  }

  const isReadAvailable = async (
    projectId: string,
    worktreeId: string,
  ): Promise<boolean> => {
    try {
      return (await readCheckout(projectId, worktreeId)) !== null;
    } catch {
      return false;
    }
  };

  return {
    ledger,
    isReadAvailable,
    withGitRead: async <T>(
      projectId: string,
      worktreeId: string,
      unavailable: T,
      read: () => Promise<T>,
    ): Promise<T> =>
      (await readCheckout(projectId, worktreeId)) ? read() : unavailable,
    resolveTargets: async (
      projectId,
      worktreeId,
    ): Promise<RepoRefreshTarget[]> => {
      const checkout = await readCheckout(projectId, worktreeId);
      if (!checkout) return [];
      if (checkout.type === 'single-repo') {
        multiRepoProjects.delete(projectId);
        return [
          {
            target: 'project',
            repoName: basename(checkout.path),
            repoPath: checkout.path,
            repoStorageKey: getProjectRepoStorageKey(),
          },
        ];
      }
      multiRepoProjects.add(projectId);
      const rootKey = getWorkspaceRootRepoStorageKey();
      const entries = await options.listRepoEntries(projectId, worktreeId);
      return entries.map((entry): RepoRefreshTarget => ({
        target: entry.repoId === rootKey ? 'workspace-root' : 'workspace-repo',
        repoId: entry.repoId,
        repoName: entry.repoName,
        repoPath: entry.repoPath,
        repoStorageKey:
          entry.repoId === rootKey
            ? rootKey
            : getWorkspaceRepoStorageKey(entry.repoId),
      }));
    },
    isMultiRepo: (projectId) => multiRepoProjects.has(projectId),
    currentBranch: (repoPath) =>
      git.readCurrentBranch(repoPath, AbortSignal.timeout(GIT_READ_TIMEOUT_MS)),
    resolveRemote: async (repoPath) => {
      const url = await git.readOriginUrl(
        repoPath,
        AbortSignal.timeout(GIT_READ_TIMEOUT_MS),
      );
      return url ? githubRepositoryOfRemote(url) : null;
    },
    readPausedHookKeys: async (projectId, worktreeId) => {
      const row = await readRow(projectId, worktreeId);
      const paused = row?.pausedHookKeys ?? [];
      if (!isStringList(paused)) throw unreadable('list of paused hooks');
      return new Set(paused);
    },
    readRefreshLedgerEntry: (projectId, worktreeId, createdAt) =>
      ledger.read({
        projectId,
        worktreeId,
        ...(createdAt !== undefined && { createdAt }),
      }),
    removeRefreshLedgerEntry: async (projectId, worktreeId, storageKey) => {
      await ledger.remove(projectId, worktreeId);
      if (storageKey !== undefined && storageKey !== worktreeId)
        await ledger.remove(projectId, storageKey);
    },
    readLastKnownPrStatus: async (projectId, worktreeId) => {
      const saved = (await readRow(projectId, worktreeId))?.lastKnownPrStatus;
      if (saved === undefined) return undefined;
      const status =
        CorePullRequestWorktreeStatusSchema.nullable().safeParse(saved);
      return status.success ? status.data : undefined;
    },
  };
}
