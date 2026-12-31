import { cloudPullRequestRoute } from '@/lib/cloud/cloud-pull-request-route';
import { cloudPullRequestRefreshBodySchema } from '@/lib/cloud/cloud-pull-request-schemas';
import {
  resolveCloudPullRequestTarget,
  resolveCloudPullRequestTargets,
} from '@/lib/cloud/cloud-pull-request-target';
import {
  refreshCloudPullRequest,
  refreshCloudPullRequestRepository,
} from '@/lib/cloud/cloud-pull-requests';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const POST = cloudPullRequestRoute(
  'pr/refresh',
  cloudPullRequestRefreshBodySchema,
  (target, body) =>
    body.repoId === undefined
      ? refreshCloudPullRequest(target)
      : refreshCloudPullRequestRepository(target),
  async (user, chatId, body) =>
    body.repoId === undefined
      ? (await resolveCloudPullRequestTargets(user, chatId))[0]
      : resolveCloudPullRequestTarget(user, chatId, { repoId: body.repoId }),
);
