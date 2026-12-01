import { v1Route } from '@/lib/observability/api-route';
import type { RestoreSharedContainerResponse } from '@canopy/protocol/shared-containers';
import { restoreDismissedContainer } from '@/lib/shared-containers/grant-service';
import { optionalOrganizationId } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ containerId: string }>;
}
export const POST = v1Route(
  'shared-containers/[containerId]/restore',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerV1(request);
    if (user instanceof Response) return user;
    try {
      const { containerId } = await params;
      const body: RestoreSharedContainerResponse = {
        container: await restoreDismissedContainer(
          user,
          optionalOrganizationId(request),
          containerId,
        ),
      };
      return Response.json(body);
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
