import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import { parseReplaceOrgProjectGrantsRequest } from '@/lib/tracked-workspaces/request-parsers';
import { isCanopyOrgProjectsEnabledForBrowserUser } from '@/lib/feature-flags/org-projects';
import {
  requireOrgProjectsApiEnabled,
  trackedWorkspaceErrorResponse,
} from '@/lib/tracked-workspaces/route-support';
import { replaceGrants } from '@/lib/tracked-workspaces/tracked-workspace-mutations';

interface RouteContext {
  params: Promise<{ orgId: string; projectId: string }>;
}

/** At most 500 grants per project; 128 KiB is generous. */
const MAX_GRANTS_BODY_BYTES = 128 * 1024;

export const PUT = accountRoute(
  'organizations/[orgId]/projects/[projectId]/grants',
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
      maxBytes: MAX_GRANTS_BODY_BYTES,
    });
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const parsed = parseReplaceOrgProjectGrantsRequest(parsedBody.body);
    if (!parsed.ok) {
      return jsonError(400, parsed.error);
    }
    const growthEnabled = await isCanopyOrgProjectsEnabledForBrowserUser(
      authResult.user,
    );
    const { orgId, projectId } = await params;
    try {
      const detail = await replaceGrants(
        authResult.user,
        projectId,
        parsed.value,
        orgId,
        growthEnabled,
      );
      return Response.json(detail);
    } catch (error) {
      return trackedWorkspaceErrorResponse(error);
    }
  },
);
