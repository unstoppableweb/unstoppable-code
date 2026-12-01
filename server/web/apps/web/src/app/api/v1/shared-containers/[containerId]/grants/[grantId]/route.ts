import { v1Route } from '@/lib/observability/api-route';
import { revokeContainerGrantById } from '@/lib/shared-containers/grant-service';
import { optionalOrganizationId } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ containerId: string; grantId: string }>;
}

export const DELETE = v1Route(
  'shared-containers/[containerId]/grants/[grantId]',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerV1(request);
    if (user instanceof Response) return user;
    try {
      const { containerId, grantId } = await params;
      await revokeContainerGrantById(
        user,
        optionalOrganizationId(request),
        containerId,
        grantId,
        'desktop',
      );
      return new Response(null, { status: 204 });
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
