import { cloudPullRequestRoute } from '@/lib/cloud/cloud-pull-request-route';
import { cloudPullRequestCreateBodySchema } from '@/lib/cloud/cloud-pull-request-schemas';
import { withCloudPullRequestMutationResult } from '@/lib/cloud/cloud-pull-request-projection';
import { createCloudPullRequest } from '@/lib/cloud/cloud-pull-requests';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Opens (or adopts) the pull request of the chat's repository worktree with
 * the owner's GitHub token (REG-3025), for the one repository `repoId` names
 * in a multi-repository worktree (REG-3023). The body is what the user saw;
 * the server refuses with `stale-state` when the branch moved since. Owner
 * only; absent while the Cloud Git gate is off.
 */
export const POST = cloudPullRequestRoute(
  'pr/create',
  cloudPullRequestCreateBodySchema,
  async (target, body) =>
    withCloudPullRequestMutationResult(
      target,
      await createCloudPullRequest(target, body),
    ),
);
