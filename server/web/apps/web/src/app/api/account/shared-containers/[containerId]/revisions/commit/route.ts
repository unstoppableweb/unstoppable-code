import { sharedContainerPackageClientVersion } from '@/lib/shared-containers/revision-detail';
import { accountRoute } from '@/lib/observability/api-route';
import { parseJsonBody } from '@/lib/teams/route-support';
import { MAX_SHARED_CONTAINER_COMMIT_REQUEST_BYTES } from '@canopy/protocol/shared-containers';
import { commitSharedContainerRevision } from '@/lib/shared-containers/revision-publish-service';
import {
  parseCommitRevisionRequest,
  optionalOrganizationId,
} from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerAccount,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ containerId: string }>;
}
export const maxDuration = 300;
export const POST = accountRoute(
  'shared-containers/[containerId]/revisions/commit',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerAccount(request);
    if (user instanceof Response) return user;
    const parsed = await parseJsonBody(request, {
      maxBytes: MAX_SHARED_CONTAINER_COMMIT_REQUEST_BYTES,
    });
    if (!parsed.ok) return parsed.response;
    try {
      const { containerId } = await params;
      return Response.json(
        await commitSharedContainerRevision(
          user,
          optionalOrganizationId(request),
          containerId,
          parseCommitRevisionRequest(parsed.body),
          sharedContainerPackageClientVersion(request),
        ),
        { status: 201 },
      );
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
