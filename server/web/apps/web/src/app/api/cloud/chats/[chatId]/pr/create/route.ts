import { cloudPullRequestRoute } from '@/lib/cloud/cloud-pull-request-route';
import { cloudPullRequestCreateBodySchema } from '@/lib/cloud/cloud-pull-request-schemas';
import { withCloudPullRequestMutationResult } from '@/lib/cloud/cloud-pull-request-projection';
import { createCloudPullRequest } from '@/lib/cloud/cloud-pull-requests';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const POST = cloudPullRequestRoute(
  'pr/create',
  cloudPullRequestCreateBodySchema,
  async (target, body) =>
    withCloudPullRequestMutationResult(
      target,
      await createCloudPullRequest(target, body),
    ),
);
