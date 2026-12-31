import {
  createW5RecordImageRepositories,
  type W5RecordImageStore,
} from '@canopy/core-runtime/node/w5/record-image-repositories';
import { getCanopyDataDir } from '../../canopy-paths';
import { withW5ProcessFileLocks } from '@canopy/execution-engine/node/w5-host-cohort/process-file-lock';
import { withW5RepositoryLocks } from '@canopy/core-runtime/node/w5/repository-locks';
import { WorktreeRegistryUnreadableError } from '@canopy/core-runtime/node/w5/worktree-list-repository';
import type { WorktreeData } from '../../types';
import type { WorktreeListRepository } from '@canopy/core-runtime/node/w5/worktree-list-repository';
import { withStorageAdmission } from '@canopy/execution-engine/node/lib/storage-admission';
import {
  getWorkspacesRootDir,
  loadWorkspaceWorktreeCheckoutRoot,
} from './workspace-cli-reads';
import {
  getSingleRepoWorktreeDir,
  getWorktreesFilePath,
  normalizeWorktree,
} from './worktree-cli-reads';

type WorktreeListDecision<T> = { rows: WorktreeData[]; value: T };
type DecideWorktreeList<T> = (
  rows: WorktreeData[],
) => WorktreeListDecision<T> | Promise<WorktreeListDecision<T>>;

function repositoryFor(
  store: W5RecordImageStore,
  workspaceId: string,
): WorktreeListRepository<WorktreeData> {
  return createW5RecordImageRepositories({
    root: getWorkspacesRootDir,
    store,
  }).worktrees<WorktreeData>({
    writer: 'desktop_cli',
    knownRowFields: new Set([
      'creation',
      'setupPhase',
      'trackedBaseBranch',
      'trackedRepoBaseBranches',
    ]),
    readRow: (row) => {
      const worktree = normalizeWorktree(row, workspaceId);
      if (!worktree) throw new WorktreeRegistryUnreadableError();
      return { ...row, ...worktree };
    },
  });
}

export function updateCliWorktreeList<T>(
  store: W5RecordImageStore,
  workspaceId: string,
  decide: DecideWorktreeList<T>,
): Promise<T> {
  return updateCliWorktreeListRepository(
    repositoryFor(store, workspaceId),
    workspaceId,
    decide,
  );
}

export function updateCliWorktreeListRepository<T>(
  worktreeListRepository: WorktreeListRepository<WorktreeData>,
  workspaceId: string,
  decide: DecideWorktreeList<T>,
): Promise<T> {
  return withStorageAdmission(
    [{ namespace: 'worktree_list', writer: 'desktop_cli' }],
    () =>
      withW5RepositoryLocks(
        [{ kind: 'list', path: getWorktreesFilePath(workspaceId) }],
        async () => {
          const previous = await worktreeListRepository.read(workspaceId);
          if (
            previous.authority === 'unreadable' ||
            (previous.authority === 'ok' && !previous.complete)
          )
            throw new WorktreeRegistryUnreadableError(
              previous.authority === 'unreadable' ? previous.error : undefined,
            );
          const decided = await decide(
            previous.authority === 'ok' ? previous.worktrees : [],
          );
          await worktreeListRepository.replace(
            workspaceId,
            decided.rows,
            previous,
          );
          return decided.value;
        },
      ),
  );
}

export async function lockCheckout<T>(
  workspaceId: string,
  worktreeId: string,
  work: () => Promise<T>,
): Promise<T> {
  const root = await loadWorkspaceWorktreeCheckoutRoot(workspaceId);
  if (!root.known && root.error !== undefined)
    throw new Error(
      `The project's settings can't be read, so its worktree checkout can't be locked: ${root.error.message}`,
    );
  return withW5ProcessFileLocks(
    [getSingleRepoWorktreeDir(workspaceId, worktreeId)],
    { dataRoot: getCanopyDataDir() },
    work,
  );
}
