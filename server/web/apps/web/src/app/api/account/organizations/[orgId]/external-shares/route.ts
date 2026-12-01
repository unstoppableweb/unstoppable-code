import { accountRoute } from '@/lib/observability/api-route';
import { listOrganizationExternalShares } from '@/lib/shared-containers/organization-external-shares';
import {
  authenticateSharedContainerAccount,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ orgId: string }>;
}

/**
 * Owners and Admins: the organization's external shares of worktrees and
 * Work Entries (CAN-3420). Members get 403.
 */
export const GET = accountRoute(
  'organizations/[orgId]/external-shares',
  async (request: Request, { params }: Context): Promise<Response> => {
    const user = await authenticateSharedContainerAccount(request);
    if (user instanceof Response) return user;
    try {
      const { orgId } = await params;
      const query = new URL(request.url).searchParams;
      const limit = query.get('limit');
      const page = await listOrganizationExternalShares(user, orgId, {
        cursor: query.get('cursor'),
        ...(limit === null ? {} : { limit: Number(limit) }),
      });
      return Response.json(page, {
        headers: { 'Cache-Control': 'private, no-store' },
      });
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
