import { CloudRepositoryError } from '@/lib/cloud/cloud-repository-errors';
import { cloudRepositoryErrorResponse } from '@/lib/cloud/cloud-repository-responses';
import { cloudRepositoryRouteErrorResponse } from '@/lib/cloud/cloud-repository-route';
import {
  gitHubCloudJson,
  requireGitHubCloudUser,
} from '@/lib/github/cloud-connection-route';
import { listGitHubCloudRepositories } from '@/lib/github/cloud-repository-listing';
import { parseGitHubCloudRepositoryListingQuery } from '@/lib/github/cloud-repository-listing-contracts';
import { cloudRoute } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ENDPOINT = 'github/repositories';

/**
 * One page of the repositories the signed-in user's GitHub token can see in
 * one connected installation, for the cloud project picker (REG-3021).
 * `?installationId=&cursor=&q=`; search filters GitHub's own pages locally
 * (see `cloud-repository-listing-contracts.ts`). Rollout-gated; never cached.
 */
export const GET = cloudRoute(ENDPOINT, async (request: Request) => {
  const gate = await requireGitHubCloudUser(request, {
    requireCloudGit: true,
  });
  if (!gate.ok) return gate.response;
  const parsed = parseGitHubCloudRepositoryListingQuery(
    new URL(request.url).searchParams,
  );
  if (!parsed.ok) {
    return cloudRepositoryErrorResponse(
      new CloudRepositoryError('cloud-repository-request-invalid'),
    );
  }
  try {
    return gitHubCloudJson(
      await listGitHubCloudRepositories(gate.user.id, parsed.input),
    );
  } catch (error) {
    return cloudRepositoryRouteErrorResponse(error, {
      endpoint: ENDPOINT,
      method: 'GET',
    });
  }
});
