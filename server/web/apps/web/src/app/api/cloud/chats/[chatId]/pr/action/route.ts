import { runCloudPullRequestAction } from '@/lib/cloud/cloud-pull-request-commands';
import { cloudPullRequestRoute } from '@/lib/cloud/cloud-pull-request-route';
import { cloudPullRequestActionBodySchema } from '@/lib/cloud/cloud-pull-request-schemas';
import { withCloudPullRequestMutationResult } from '@/lib/cloud/cloud-pull-request-projection';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Push & Create PR, Merge and Update base branch of the chat's repository
 * worktree's pull request (REG-3025), with the owner's GitHub token and the
 * identity the user saw, on the one repository `repoId` names in a
 * multi-repository worktree (REG-3023). Owner only; absent while Cloud
 * Git is off. Rebasing on retarget is not offered.
 */
export const POST = cloudPullRequestRoute(
  'pr/action',
  cloudPullRequestActionBodySchema,
  async (target, body) => {
    const outcome = await runCloudPullRequestAction(target, body);
    return outcome.pending
      ? outcome
      : withCloudPullRequestMutationResult(target, outcome);
  },
);
