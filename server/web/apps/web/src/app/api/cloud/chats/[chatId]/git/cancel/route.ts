import { cloudPullRequestRoute } from '@/lib/cloud/cloud-pull-request-route';
import { cloudGitCancelBodySchema } from '@/lib/cloud/cloud-pull-request-schemas';
import { cancelCloudGitOperation } from '@/lib/cloud/cloud-worktree-git-actions';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Cancels a running git operation of the chat's repository worktree: the
 * header's cancel ✕ (REG-3025). Owner only; absent while Cloud Git
 * is off. The pending action then settles as
 * cancelled, or with its result when it finished first.
 */
export const POST = cloudPullRequestRoute(
  'git/cancel',
  cloudGitCancelBodySchema,
  async (target, body) => {
    await cancelCloudGitOperation(target, body.operationId);
    return { cancelled: true };
  },
);
