import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import { setOrganizationRepositoryHidden } from '@/lib/tracked-workspaces/organization-repository-admin';
import { parseSetOrganizationRepositoryHiddenRequest } from '@/lib/tracked-workspaces/request-parsers';
import {
  ORG_PROJECT_SMALL_BODY_MAX_BYTES,
  requireOrgProjectsApiEnabled,
  trackedWorkspaceErrorResponse,
} from '@/lib/tracked-workspaces/route-support';

interface RouteContext {
  params: Promise<{ orgId: string; repositoryId: string }>;
}

/**
 * Hide or unhide one repository from seeding (CAN-3414). Hiding also archives
 * the repository's seeded project; unhiding restores the project the hide
 * archived. OWNER/ADMIN only (404 otherwise), gated on the org-projects flag.
 */
export const PUT = accountRoute(
  'organizations/[orgId]/projects/repositories/[repositoryId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const disabled = await requireOrgProjectsApiEnabled(authResult.user);
    if (disabled) {
      return disabled;
    }
    const parsedBody = await parseJsonBody(request, {
      maxBytes: ORG_PROJECT_SMALL_BODY_MAX_BYTES,
    });
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const parsed = parseSetOrganizationRepositoryHiddenRequest(parsedBody.body);
    if (!parsed.ok) {
      return jsonError(400, parsed.error);
    }
    const { orgId, repositoryId } = await params;
    try {
      const result = await setOrganizationRepositoryHidden(
        authResult.user,
        orgId,
        repositoryId,
        parsed.value,
      );
      return Response.json(result);
    } catch (error) {
      return trackedWorkspaceErrorResponse(error);
    }
  },
);
