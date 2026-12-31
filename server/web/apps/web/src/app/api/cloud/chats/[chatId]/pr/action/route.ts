import { runCloudPullRequestAction } from '@/lib/cloud/cloud-pull-request-commands';
import { cloudPullRequestRoute } from '@/lib/cloud/cloud-pull-request-route';
import { cloudPullRequestActionBodySchema } from '@/lib/cloud/cloud-pull-request-schemas';
import { withCloudPullRequestMutationResult } from '@/lib/cloud/cloud-pull-request-projection';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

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
