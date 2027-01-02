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
import { readWorkspaceWorktreesDetailed } from './workspace-persistence';
import { resolveProjectReferenceRepoPath } from './project-reference-repo';
import { resolveWorkspaceReferenceRepoPath } from './workspace-reference-repo';
import { canonicalizePossiblyMissingPath } from '@canopy/core-runtime/node/git/worktree-registration-removal';
import {
  inspectWorktreeCreationRecoveryWith,
  type CreationRecoveryInspectPorts,
} from '@canopy/core-runtime/node/worktree/creation-recovery-inspect';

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
