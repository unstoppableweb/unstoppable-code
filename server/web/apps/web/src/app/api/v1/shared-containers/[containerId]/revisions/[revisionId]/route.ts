import { sharedContainerPackageClientVersion } from '@/lib/shared-containers/revision-detail';
import { v1Route } from '@/lib/observability/api-route';
import { fetchSharedContainerRevision } from '@/lib/shared-containers/revision-publish-service';
import { optionalOrganizationId } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ containerId: string; revisionId: string }>;
}
export const GET = v1Route(
  'shared-containers/[containerId]/revisions/[revisionId]',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerV1(request);
    if (user instanceof Response) return user;
    try {
      const { containerId, revisionId } = await params;
      return Response.json(
        await fetchSharedContainerRevision(
          user,
          optionalOrganizationId(request),
          containerId,
          revisionId,
          sharedContainerPackageClientVersion(request),
        ),
      );
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
