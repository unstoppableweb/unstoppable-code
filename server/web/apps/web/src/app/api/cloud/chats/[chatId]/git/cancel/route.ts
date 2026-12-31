import { cloudPullRequestRoute } from '@/lib/cloud/cloud-pull-request-route';
import { cloudGitCancelBodySchema } from '@/lib/cloud/cloud-pull-request-schemas';
import { cancelCloudGitOperation } from '@/lib/cloud/cloud-worktree-git-actions';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const POST = cloudPullRequestRoute(
  'git/cancel',
  cloudGitCancelBodySchema,
  async (target, body) => {
    await cancelCloudGitOperation(target, body.operationId);
    return { cancelled: true };
  },
);
