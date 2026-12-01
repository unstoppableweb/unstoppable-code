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

/**
 * The chat's repository worktree's pull requests, CI checks and git sample
 * (REG-3025), read with the owner's GitHub token: every repository merged
 * into one status, or only the one `repoId` names (REG-3023). A POST because
 * it records each repository's last pull request. Owner only; absent while
 * the Cloud Git gate is off. Never wakes the sandbox.
 */
export const POST = cloudPullRequestRoute(
  'pr/refresh',
  cloudPullRequestRefreshBodySchema,
  (target, body) =>
    body.repoId === undefined
      ? refreshCloudPullRequest(target)
      : refreshCloudPullRequestRepository(target),
  async (user, chatId, body) =>
    body.repoId === undefined
      ? // Any repository's target covers the whole worktree; the root's.
        (await resolveCloudPullRequestTargets(user, chatId))[0]
      : resolveCloudPullRequestTarget(user, chatId, { repoId: body.repoId }),
);
