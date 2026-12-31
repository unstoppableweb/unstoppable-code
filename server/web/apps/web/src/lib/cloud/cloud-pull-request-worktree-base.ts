import { updateCloudWorktree } from './cloud-worktrees';
import type { CloudPullRequestTarget } from './cloud-pull-request-target';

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
