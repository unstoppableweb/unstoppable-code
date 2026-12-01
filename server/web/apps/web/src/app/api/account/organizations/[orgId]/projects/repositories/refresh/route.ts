import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser } from '@/lib/session-user';
import { refreshOrganizationProjectsFromGitHub } from '@/lib/tracked-workspaces/organization-repository-admin';
import {
  organizationGitHubErrorResponse,
  requireOrgProjectsApiEnabled,
} from '@/lib/tracked-workspaces/route-support';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

/**
 * "Refresh from GitHub" (CAN-3414): run organization project seeding now and
 * return its counts. Seeding is growth, so the org-projects flag gates it the
 * same way it gates seeding on connect. OWNER/ADMIN only; the service answers
 * 404 to anyone else before GitHub is called.
 */
export const POST = accountRoute(
  'organizations/[orgId]/projects/repositories/refresh',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const disabled = await requireOrgProjectsApiEnabled(authResult.user);
    if (disabled) {
      return disabled;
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
