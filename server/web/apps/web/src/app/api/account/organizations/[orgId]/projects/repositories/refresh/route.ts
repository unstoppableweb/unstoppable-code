import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser } from '@/lib/session-user';
import { refreshOrganizationProjectsFromGitHub } from '@/lib/tracked-workspaces/organization-repository-admin';
import { organizationGitHubErrorResponse } from '@/lib/tracked-workspaces/route-support';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const POST = accountRoute(
  'organizations/[orgId]/projects/repositories/refresh',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { orgId } = await params;
    try {
      const result = await refreshOrganizationProjectsFromGitHub(
        authResult.user,
        orgId,
      );
      return Response.json(result);
    } catch (error) {
      return organizationGitHubErrorResponse(error);
    }
  },
);
