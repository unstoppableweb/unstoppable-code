import { join } from 'node:path';
import type * as WorktreeRepositories from '@canopy/code-graph/host/worktree-repositories';
import { CanopyOperationError } from '@canopy/core-runtime';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { worktreeCheckoutName } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import type { WorkspaceConfigFile } from '@canopy/core-runtime/node/workspace/workspace-config-types';
import { worktreeCheckoutRootOfManifest } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import type { WorktreeRepoEntriesLister } from '@canopy/core-runtime/node/worktree/daemon-worktree-reads';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/protocol/ui-labels';

/*
 * `worktree:list-repo-entries` for this computer's own windows (CAN-9912):
 * a code workspace worktree's repositories as Electron main's
 * listWorkspaceWorktreeRepoEntries lists them, read from this root's files.
 * Read-only. Remote Control keeps main's in-process listing (CAN-8398).
 */

export interface DaemonWorktreeRepoEntriesOptions {
  readonly dataRoot: string;
  readonly normalizer: WorkspaceConfigNormalizer;
  /** Whether a directory is a Git checkout; absent where none can be probed. */
  readonly isGitRepo: () =>
    | ((directory: string) => Promise<boolean>)
    | undefined;
}

/** The code-graph listing, loaded as plan-detected-sources loads it. */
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

function refuse(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    retry: { kind: 'never' },
  });
}

export function createDaemonWorktreeRepoEntriesLister(
  options: DaemonWorktreeRepoEntriesOptions,
): WorktreeRepoEntriesLister {
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  }).manifest();

  return async (workspaceId, worktreeId) => {
    const isGitRepo = options.isGitRepo();
    if (!isGitRepo) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Repository listing is unavailable on this daemon.',
        retry: { kind: 'never' },
      });
    }
    // As main: an unreadable manifest lists as an empty multi-repo one.
    let document: unknown = null;
    let config: WorkspaceConfigFile = {
      version: 1,
      type: 'multi-repo',
      repos: [],
    };
    try {
      const manifest = await manifests.read(workspaceId);
      config = options.normalizer.normalizeWorkspaceConfig(manifest).config;
      if (manifest.authority === 'ok') document = manifest.document;
    } catch {
      document = null;
    }
    if (config.type !== 'multi-repo' && config.type !== 'single-repo') {
      throw refuse('Only code workspace worktrees list repositories here.');
    }
    const worktreePath = join(
      workspacesRoot,
      workspaceId,
      worktreeCheckoutRootOfManifest(document),
      worktreeCheckoutName(workspaceId, worktreeId),
    );
    const repoNameById = new Map(
      config.repos.map((repo) => [repo.id, repo.name]),
    );
    const list = await loadRepositoryListing();
    const repositories = await list(
      worktreePath,
      {
        multiRepo: config.type === 'multi-repo',
        hasSourceRepo:
          config.type === 'multi-repo' && Boolean(config.sourceRepoPath),
      },
      isGitRepo,
    );
    return repositories.map((repository) => ({
      repoId: repository.repoId,
      repoName:
        repository.repoId === WORKSPACE_ROOT_REPO_ID
          ? WORKSPACE_ROOT_REPO_NAME
          : (repoNameById.get(repository.repoId) ?? repository.repoId),
      repoPath: repository.rootPath,
    }));
  };
}
