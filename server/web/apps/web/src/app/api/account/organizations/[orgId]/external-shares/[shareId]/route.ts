import { accountRoute } from '@/lib/observability/api-route';
import { removeOrganizationExternalShare } from '@/lib/shared-containers/organization-external-shares';
import {
  authenticateSharedContainerAccount,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ orgId: string; shareId: string }>;
}

/** Owners and Admins: remove one external share right away (CAN-3420). */
export const DELETE = accountRoute(
  'organizations/[orgId]/external-shares/[shareId]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const user = await authenticateSharedContainerAccount(request);
    if (user instanceof Response) return user;
    try {
      const { orgId, shareId } = await params;
      await removeOrganizationExternalShare(user, orgId, shareId);
      return new Response(null, { status: 204 });
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
