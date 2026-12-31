import { getWorkspaceRepository } from '@/lib/cloud/cloud-repositories';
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

const ENDPOINT = 'workspaces/[workspaceId]/repository';

interface RouteContext {
  params: Promise<{ workspaceId: string }>;
}

export const GET = cloudRoute(
  ENDPOINT,
  async (request: Request, context: RouteContext) => {
    const gate = await requireGitHubCloudUser(request, {
      requireCloudGit: true,
    });
    if (!gate.ok) return gate.response;
    const { workspaceId } = await context.params;
    if (!isUuid(workspaceId)) return gitHubCloudNotFoundResponse();
    try {
      const repository = await getWorkspaceRepository(
        gate.user.id,
        canonicalizeUuid(workspaceId),
      );
      return gitHubCloudJson({ repository });
    } catch (error) {
      return cloudRepositoryRouteErrorResponse(error, {
        endpoint: ENDPOINT,
        method: 'GET',
      });
    }
  },
);
