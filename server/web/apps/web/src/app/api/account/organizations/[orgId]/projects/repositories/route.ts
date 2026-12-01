import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser } from '@/lib/session-user';
import { listOrganizationRepositories } from '@/lib/tracked-workspaces/organization-repository-admin';
import {
  organizationGitHubErrorResponse,
  requireOrgProjectsApiEnabled,
} from '@/lib/tracked-workspaces/route-support';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

/**
 * Admin Repositories list (CAN-3414): the GitHub App installation's
 * repositories with their hidden state and existing project. OWNER/ADMIN only
 * (the service answers 404 to anyone else) and gated on the org-projects flag.
 */
export const GET = accountRoute(
  'organizations/[orgId]/projects/repositories',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const disabled = await requireOrgProjectsApiEnabled(authResult.user);
    if (disabled) {
      return disabled;
    }
    const search = new URL(request.url).searchParams;
    const cursor = search.get('cursor');
    const fresh = search.get('fresh') === '1';
    const { orgId } = await params;
    try {
      const page = await listOrganizationRepositories(authResult.user, orgId, {
        ...(cursor ? { cursor } : {}),
        ...(fresh ? { fresh: true } : {}),
      });
      return Response.json(page);
    } catch (error) {
      return organizationGitHubErrorResponse(error);
    }
  },
);
