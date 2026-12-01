import { v1Route } from '@/lib/observability/api-route';
import { dismissReceivedContainer } from '@/lib/shared-containers/grant-service';
import { optionalOrganizationId } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ containerId: string }>;
}
export const DELETE = v1Route(
  'shared-containers/[containerId]/dismiss',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerV1(request);
    if (user instanceof Response) return user;
    try {
      const { containerId } = await params;
      await dismissReceivedContainer(
        user,
        optionalOrganizationId(request),
        containerId,
        'desktop',
      );
      return new Response(null, { status: 204 });
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
