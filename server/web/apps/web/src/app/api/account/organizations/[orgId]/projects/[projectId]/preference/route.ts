import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import { parseSetOrgProjectPreferenceRequest } from '@/lib/tracked-workspaces/request-parsers';
import {
  ORG_PROJECT_SMALL_BODY_MAX_BYTES,
  requireOrgProjectsApiEnabled,
  trackedWorkspaceErrorResponse,
} from '@/lib/tracked-workspaces/route-support';
import { setPreference } from '@/lib/tracked-workspaces/tracked-workspace-mutations';

interface RouteContext {
  params: Promise<{ orgId: string; projectId: string }>;
}

export const PUT = accountRoute(
  'organizations/[orgId]/projects/[projectId]/preference',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const disabled = await requireOrgProjectsApiEnabled(authResult.user, {
      growth: false,
    });
    if (disabled) {
      return disabled;
    }
    const parsedBody = await parseJsonBody(request, {
      maxBytes: ORG_PROJECT_SMALL_BODY_MAX_BYTES,
    });
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const parsed = parseSetOrgProjectPreferenceRequest(parsedBody.body);
    if (!parsed.ok) {
      return jsonError(400, parsed.error);
    }
    const { orgId, projectId } = await params;
    try {
      const summary = await setPreference(
        authResult.user,
        projectId,
        parsed.value.preference,
        undefined,
        orgId,
      );
      return Response.json(summary);
    } catch (error) {
      return trackedWorkspaceErrorResponse(error);
    }
  },
);
