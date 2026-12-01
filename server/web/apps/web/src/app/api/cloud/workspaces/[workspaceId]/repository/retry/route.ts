import {
  CLOUD_REPOSITORY_RETRY_AFTER_SECONDS,
  retryWorkspaceRepositoryProvisioning,
} from '@/lib/cloud/cloud-repositories';
import { cloudRepositoryRouteErrorResponse } from '@/lib/cloud/cloud-repository-route';
import {
  gitHubCloudJson,
  gitHubCloudNotFoundResponse,
  requireGitHubCloudUser,
} from '@/lib/github/cloud-connection-route';
import { cloudRoute } from '@/lib/observability/api-route';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ENDPOINT = 'workspaces/[workspaceId]/repository/retry';

interface RouteContext {
  params: Promise<{ workspaceId: string }>;
}

/**
 * Retry setup of an owned repository project (REG-3021). All scope comes
 * from the stored creation attempt; any request body is ignored. The service
 * reacquires GitHub authorization before any mutation and refuses a stored
 * failure Retry setup cannot repair with that stored code at its contract
 * status (409 for a conflict, 422 for a manifest failure) and no mutation.
 *
 * 200 with the repository when it is READY (unchanged) or FAILED; 202 with
 * `Retry-After` while it is PENDING (this or another holder is running).
 */
export const POST = cloudRoute(
  ENDPOINT,
  async (request: Request, context: RouteContext) => {
    const gate = await requireGitHubCloudUser(request, {
      requireCloudGit: true,
    });
    if (!gate.ok) return gate.response;
    const { workspaceId } = await context.params;
    if (!isUuid(workspaceId)) return gitHubCloudNotFoundResponse();
    try {
      const repository = await retryWorkspaceRepositoryProvisioning(
        gate.user.id,
        canonicalizeUuid(workspaceId),
      );
      return repository.provisioning.state === 'PENDING'
        ? gitHubCloudJson(
            { repository },
            {
              status: 202,
              headers: {
                'Retry-After': String(CLOUD_REPOSITORY_RETRY_AFTER_SECONDS),
              },
            },
          )
        : gitHubCloudJson({ repository });
    } catch (error) {
      return cloudRepositoryRouteErrorResponse(error, {
        endpoint: ENDPOINT,
        method: 'POST',
      });
    }
  },
);
