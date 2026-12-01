import { sharedContainerPackageClientVersion } from '@/lib/shared-containers/revision-detail';
import { v1Route } from '@/lib/observability/api-route';
import type { SharedContainerDetail } from '@canopy/protocol/shared-containers';
import { resolveLatestAccessibleRevision } from '@/lib/shared-containers/container-service';
import { optionalOrganizationId } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ containerId: string }>;
}
export const GET = v1Route(
  'shared-containers/[containerId]/revisions/latest',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerV1(request);
    if (user instanceof Response) return user;
    try {
      const { containerId } = await params;
      const body: SharedContainerDetail = await resolveLatestAccessibleRevision(
        user,
        optionalOrganizationId(request),
        containerId,
        sharedContainerPackageClientVersion(request),
      );
      return Response.json(body);
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
