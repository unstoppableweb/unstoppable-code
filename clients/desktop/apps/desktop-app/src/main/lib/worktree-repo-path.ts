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

export function resolveWorktreeRepoPath(request: WorktreeRepoRequest): string {
  return resolveRepoPath(request, resolveWorkspaceMemberCheckoutDir);
}

export function resolveWorktreeOwnRepoPath(
  request: WorktreeRepoRequest,
): string {
  return resolveRepoPath(request, getWorkspaceWorktreeRepoDir);
}
