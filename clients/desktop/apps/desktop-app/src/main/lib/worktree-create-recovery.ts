import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { withArchivedWorkspaceOperationLock } from './archived-containers';
import { withW5RepositoryLock } from './w5-repository-locks';
import {
  hasDestructiveWorktreeOwner,
  withSharedLifecycleJournalAccess,
} from './w5-destructive-recovery';
import { isWorkspaceTargetRemovalPending } from './workspace-target-exclusion';
import { getArchivedContainerManifestPath, w5RecordReadPaths } from './paths';
import { withW5Commit } from './w5-commit-log-file-store';
import { afterW5Apply } from './w5-commit-scope';
import { WORKTREE_LIST_STORAGE, withStorageAdmission } from './w5-storage';
import { getGitCommonDir } from './git';
import {
  removeAbsentWorktreeRegistrations,
  hasWorktreeRegistration,
} from './worktree-registration-removal';
import { isAbsolute, relative } from 'node:path';
import type {
  WorkspaceConfigFile,
  WorkspaceReadinessIssue,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import { listCheckedOutBranches, listRegisteredWorktreePaths } from './git';
import {
  getWorktreeDir,
  getWorkspaceWorktreeRepoDir,
  getWorkspaceWorktreeRootRepoDir,
  getWorkspaceWorktreesRootDir,
} from './paths';
import {
  readWorkspaceWorktreesDetailed,
  readWorkspaceWorktreesUnlocked,
} from './workspace-persistence';
import { resolveProjectReferenceRepoPath } from './project-reference-repo';
import { resolveWorkspaceReferenceRepoPath } from './workspace-reference-repo';
import { canonicalizePossiblyMissingPath } from './worktree-registration-removal';
import {
  inspectWorktreeCreationRecoveryWith,
  type CreationRecoveryInspectPorts,
} from '@canopy/core-runtime/node/worktree/creation-recovery-inspect';

// Tests swap these two after load, so they call through; the rest bind
// directly at load, so a later jest.spyOn on them never reaches the
// inspection: replace them with jest.mock before this module loads.
const inspectPorts: CreationRecoveryInspectPorts<WorktreeData> = {
  readWorktrees: (workspaceId) =>
    readWorkspaceWorktreesDetailed(workspaceId, {
      persistRemovalCleanup: false,
    }),
  worktreeDir: (workspaceId, worktreeId) =>
    getWorktreeDir(workspaceId, worktreeId),
  rootRepoDir: getWorkspaceWorktreeRootRepoDir,
  repoDir: getWorkspaceWorktreeRepoDir,
  worktreesRootDir: getWorkspaceWorktreesRootDir,
  projectReferenceRepoPath: resolveProjectReferenceRepoPath,
  workspaceReferenceRepoPath: resolveWorkspaceReferenceRepoPath,
  canonicalizePossiblyMissingPath,
  listRegisteredWorktreePaths,
  listCheckedOutBranches,
};

/** Read-only D3/B4 diagnostics. Never adopts, resumes or removes a checkout. */
export function inspectWorktreeCreationRecovery(
  workspaceId: string,
  config: WorkspaceConfigFile,
  rows?: readonly WorktreeData[],
): Promise<WorkspaceReadinessIssue[]> {
  return inspectWorktreeCreationRecoveryWith(
    inspectPorts,
    workspaceId,
    config,
    rows,
  );
}

/** Startup only repairs an unlisted, absent checkout; it never removes files or branches. */
export async function repairOrphanedWorktreeRegistration(
  workspaceId: string,
  config: WorkspaceConfigFile,
  recovery: NonNullable<WorkspaceReadinessIssue['recovery']>,
): Promise<boolean> {
  if (
    recovery.phase !== 'orphan-checkout' ||
    recovery.workspaceId !== workspaceId
  )
    return false;
  const root = await canonicalizePossiblyMissingPath(
    getWorkspaceWorktreesRootDir(workspaceId),
  );
  const checkout = await canonicalizePossiblyMissingPath(recovery.checkoutPath);
  const child = relative(root, checkout);
  const worktreeId = child.split(/[\\/]/)[0];
  if (!worktreeId || child.startsWith('..') || isAbsolute(child)) return false;
  const common = await getGitCommonDir(recovery.repositoryPath);
  const identity = await lstat(common);
  const sameRepository = async (
    repositoryPath: string = recovery.repositoryPath,
  ): Promise<boolean> => {
    // The source may be rebound while its former common directory still exists.
    if ((await getGitCommonDir(repositoryPath)) !== common) return false;
    const fresh = await lstat(common);
    return (
      fresh.dev === identity.dev &&
      fresh.ino === identity.ino &&
      fresh.birthtimeMs === identity.birthtimeMs
    );
  };
  const absent = async (path: string): Promise<boolean> => {
    try {
      await lstat(path);
      return false;
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      )
        return true;
      throw error;
    }
  };
  const listLock = {
    kind: 'list',
    path: w5RecordReadPaths.worktrees(workspaceId),
  } as const;
  return withStorageAdmission([WORKTREE_LIST_STORAGE], () =>
    withArchivedWorkspaceOperationLock(workspaceId, () =>
      withW5RepositoryLock(listLock, () =>
        withSharedLifecycleJournalAccess(async () => {
          const canRemove = async (): Promise<boolean> => {
            if (
              isWorkspaceTargetRemovalPending(workspaceId, worktreeId) ||
              (await hasDestructiveWorktreeOwner(
                workspaceId,
                worktreeId,
                recovery.checkoutPath,
              ))
            )
              return false;
            if (
              !(await absent(
                join(root, `.${worktreeId}.archive-quarantine`),
              )) ||
              !(await absent(
                getArchivedContainerManifestPath(workspaceId, worktreeId),
              )) ||
              !(await absent(recovery.checkoutPath))
            )
              return false;
            if (!(await sameRepository())) return false;
            const read = await readWorkspaceWorktreesUnlocked(workspaceId);
            if (read.authority !== 'ok' && read.authority !== 'absent')
              return false;
            // The same inspection proves scope/ownership again under the list lock.
            const issues = await inspectWorktreeCreationRecovery(
              workspaceId,
              config,
              read.worktrees,
            );
            let orphan = false;
            for (const { recovery: candidate } of issues) {
              if (
                candidate?.phase === 'orphan-checkout' &&
                candidate.checkoutPath === recovery.checkoutPath &&
                candidate.branchName === recovery.branchName &&
                (await sameRepository(candidate.repositoryPath))
              ) {
                orphan = true;
                break;
              }
            }
            return (
              orphan &&
              (await sameRepository()) &&
              !isWorkspaceTargetRemovalPending(workspaceId, worktreeId) &&
              !(await hasDestructiveWorktreeOwner(
                workspaceId,
                worktreeId,
                recovery.checkoutPath,
              )) &&
              (await absent(recovery.checkoutPath))
            );
          };
          if (!(await canRemove())) return false;
          let repaired = false;
          await withW5Commit(
            {
              operation: 'internal.worktree.recovery.repair-registration',
              locks: [listLock],
              fenceLockedFiles: true,
            },
            async () => {
              // Refuse before Git effects if the authority cannot fence ownership.
              await afterW5Apply(async () => {
                if (!(await canRemove())) return;
                await removeAbsentWorktreeRegistrations(
                  common,
                  [recovery.checkoutPath],
                  { canRemove },
                );
                repaired = !(await hasWorktreeRegistration(common, [
                  recovery.checkoutPath,
                ]));
              });
            },
          );
          return repaired;
        }),
      ),
    ),
  );
}
