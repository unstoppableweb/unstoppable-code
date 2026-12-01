import { updateCloudWorktree } from './cloud-worktrees';
import type { CloudPullRequestTarget } from './cloud-pull-request-target';

/**
 * Records a retargeted PR's base as the worktree's tracked base branch
 * through the worktree service (REG-3025): metadata only, no git operation.
 * In a multi-repository worktree only the target's repository changes
 * (REG-3023).
 */
export async function updateCloudWorktreeBaseBranch(
  target: CloudPullRequestTarget,
  baseBranch: string,
): Promise<void> {
  await updateCloudWorktree(target.userId, target.worktreeExternalId, {
    baseBranch,
    ...(target.repositories === undefined
      ? {}
      : { repoId: target.repository.externalId }),
  });
}
