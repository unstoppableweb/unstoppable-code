import { sharedContainerPackageClientVersion } from '@/lib/shared-containers/revision-detail';
import { accountRoute } from '@/lib/observability/api-route';
import { fetchSharedContainerRevision } from '@/lib/shared-containers/revision-publish-service';
import { optionalOrganizationId } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerAccount,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ containerId: string; revisionId: string }>;
}
export const GET = accountRoute(
  'shared-containers/[containerId]/revisions/[revisionId]',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerAccount(request);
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
