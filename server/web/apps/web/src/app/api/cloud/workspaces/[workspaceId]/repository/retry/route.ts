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
