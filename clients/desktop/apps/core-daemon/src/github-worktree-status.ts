import { stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { RuntimeModule } from '@canopy/core-runtime';
import type { GitRepositoryRead } from '@canopy/core-runtime/node/git/repository-reads';
import {
  createCorePullRequestWorktreeStatusModule,
  type ResolvedWorktreePrStatusTarget,
  type WorktreePrStatusReadHost,
} from '@canopy/core-runtime/node/github';
import type { PrTrackingReader } from '@canopy/core-runtime/node/github/pr-tracking-snapshot';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  worktreeCheckoutName,
  worktreeCheckoutNameOfRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { readWorktreeList } from '@canopy/core-runtime/node/workspace/read-formats';
import { worktreeCheckoutRootOfManifest } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import type { WorktreeRepoEntriesLister } from '@canopy/core-runtime/node/worktree/daemon-worktree-reads';
import { CORE_PULL_REQUEST_WORKTREE_STATUS_GRANTS } from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';

export const CORE_PULL_REQUEST_WORKTREE_STATUS_CALLER_GRANTS = [
  CORE_PULL_REQUEST_WORKTREE_STATUS_GRANTS.read,
] as const;

const BRANCH_REF_PREFIX = 'refs/heads/';

export interface DaemonGitHubWorktreeStatusOptions {
  readonly dataRoot: string;
  readonly normalizer: Pick<
    WorkspaceConfigNormalizer,
    'normalizeWorkspaceConfig'
  >;
  readonly listRepoEntries: WorktreeRepoEntriesLister;
  readonly readGit: (
    read: GitRepositoryRead,
    repoPath: string,
    signal: AbortSignal,
  ) => Promise<string>;
  readonly prTrackingReader: () => PrTrackingReader | undefined;
  readonly now?: () => Date;
}

function isSafeSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value !== '.' &&
    value !== '..' &&
    !/[\\/\0]/.test(value)
  );
}

function isDetachedHeadExit(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = 'code' in error ? error.code : undefined;
  const exitCode = 'exitCode' in error ? error.exitCode : undefined;
  return (code === 'exit_status' && exitCode === 1) || code === 1;
}

export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? error.code
        : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

async function resolveCheckoutName(
  workspacesRoot: string,
  projectId: string,
  worktreeId: string,
): Promise<string> {
  try {
    const list = readWorktreeList(
      await readNodeW5File(join(workspacesRoot, projectId, 'worktrees.json')),
      projectId,
    );
    if (list.authority === 'ok') {
      const row = list.worktrees.find(
        (entry) => entry.uuid === worktreeId || entry.storageKey === worktreeId,
      );
      if (row) return worktreeCheckoutNameOfRow(row);
    }
  } catch {}
  return worktreeCheckoutName(projectId, worktreeId);
}

export function createDaemonGitHubWorktreeStatusHost(
  options: DaemonGitHubWorktreeStatusOptions,
): WorktreePrStatusReadHost {
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  }).manifest();

  async function hasOrigin(
    repoPath: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const names = await options.readGit(
      { kind: 'remote-names' },
      repoPath,
      signal,
    );
    return names.split('\n').some((name) => name.trim() === 'origin');
  }

  return {
    async resolveTarget(
      projectId,
      worktreeId,
    ): Promise<ResolvedWorktreePrStatusTarget> {
      if (isBotProjectId(projectId)) return { kind: 'none' };
      let document: unknown = null;
      let workspaceType: string | null = null;
      try {
        const manifest = await manifests.read(projectId);
        if (manifest.authority === 'ok') {
          document = manifest.document;
          workspaceType =
            options.normalizer.normalizeWorkspaceConfig(manifest).config.type;
        }
      } catch {
        document = null;
      }
      if (workspaceType === 'cowork') {
        return { kind: 'none' };
      }
      if (workspaceType === 'multi-repo') {
        const entries = await options
          .listRepoEntries(projectId, worktreeId)
          .catch(() => []);
        return {
          kind: 'multi',
          repos: entries.map((entry) => ({
            repoId: entry.repoId,
            repoName: entry.repoName,
            repoPath: entry.repoPath,
          })),
        };
      }
      const checkoutName = await resolveCheckoutName(
        workspacesRoot,
        projectId,
        worktreeId,
      );
      if (!isSafeSegment(checkoutName)) return { kind: 'none' };
      const checkoutDir = join(
        workspacesRoot,
        projectId,
        worktreeCheckoutRootOfManifest(document),
        checkoutName,
      );
      const repoName = basename(checkoutDir);
      return {
        kind: 'single',
        repo: {
          repoId: repoName,
          repoName,
          repoPath: checkoutDir,
        },
      };
    },
    async readCurrentBranch(repoPath, signal) {
      try {
        const raw = await options.readGit(
          { kind: 'symbolic-head' },
          repoPath,
          signal,
        );
        const ref = raw.replace(/\r?\n$/, '');
        return ref.startsWith(BRANCH_REF_PREFIX)
          ? ref.slice(BRANCH_REF_PREFIX.length)
          : 'HEAD';
      } catch (error) {
        if (signal.aborted) throw error;
        if (isDetachedHeadExit(error)) return 'HEAD';
        if (!(await isDirectory(repoPath))) return '';
        throw error;
      }
    },
    async readOriginUrl(repoPath, signal) {
      try {
        const url = (
          await options.readGit({ kind: 'origin-url' }, repoPath, signal)
        ).trim();
        return url.length > 0 ? url : null;
      } catch (error) {
        if (signal.aborted || (await hasOrigin(repoPath, signal))) throw error;
        return null;
      }
    },
    prTrackingReader: options.prTrackingReader,
    ...(options.now ? { now: options.now } : {}),
  };
}

export function createDaemonGitHubWorktreeStatusModule(
  options: DaemonGitHubWorktreeStatusOptions,
): RuntimeModule {
  return createCorePullRequestWorktreeStatusModule(
    createDaemonGitHubWorktreeStatusHost(options),
  );
}
