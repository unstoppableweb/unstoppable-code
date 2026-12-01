import { accountRoute } from '@/lib/observability/api-route';
import { revokeContainerGrant } from '@/lib/shared-containers/grant-service';
import { requireOrganizationId } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerAccount,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ containerId: string; recipientId: string }>;
}
export const DELETE = accountRoute(
  'shared-containers/[containerId]/recipients/[recipientId]',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerAccount(request);
    if (user instanceof Response) return user;
    try {
      const { containerId, recipientId } = await params;
      await revokeContainerGrant(
        user,
        requireOrganizationId(request),
        containerId,
        recipientId,
      );
      return new Response(null, { status: 204 });
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
