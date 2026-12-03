import { WORKSPACE_ROOT_REPO_ID } from '@canopy/desktop-shared/types';
import { getWorkspaceWorktreeRepoDir } from './paths';
import {
  resolveWorkspaceMemberCheckoutDir,
  resolveWorktreeCwd,
} from './resolve-worktree';

interface WorktreeRepoRequest {
  projectId: string;
  worktreeId: string;
  repoId?: string;
}

function resolveRepoPath(
  request: WorktreeRepoRequest,
  memberDir: (projectId: string, worktreeId: string, repoId: string) => string,
): string {
  if (request.repoId && request.repoId !== WORKSPACE_ROOT_REPO_ID) {
    return memberDir(request.projectId, request.worktreeId, request.repoId);
  }
  return resolveWorktreeCwd(request.projectId, request.worktreeId);
}

/**
 * The checkout a worktree branch request targets: the worktree root for an
 * absent `repoId` or `WORKSPACE_ROOT_REPO_ID`, otherwise that member's
 * checkout under the worktree, shared with its group when it shares one.
 */
export function resolveWorktreeRepoPath(request: WorktreeRepoRequest): string {
  return resolveRepoPath(request, resolveWorkspaceMemberCheckoutDir);
}

/**
 * Develop's checkout for fetch, pull, merge, commit and push: a member's own
 * `repos/<repoId>`, never the shared checkout. Shared-alias writes of these
 * are CAN-8383.
 */
export function resolveWorktreeOwnRepoPath(
  request: WorktreeRepoRequest,
): string {
  return resolveRepoPath(request, getWorkspaceWorktreeRepoDir);
}
