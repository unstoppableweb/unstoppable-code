import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import { parseOrgProjectLifecycleRequest } from '@/lib/tracked-workspaces/request-parsers';
import {
  ORG_PROJECT_SMALL_BODY_MAX_BYTES,
  requireOrgProjectsApiEnabled,
  trackedWorkspaceErrorResponse,
} from '@/lib/tracked-workspaces/route-support';
import { applyLifecycle } from '@/lib/tracked-workspaces/tracked-workspace-mutations';

interface RouteContext {
  params: Promise<{ orgId: string; projectId: string }>;
}

export const POST = accountRoute(
  'organizations/[orgId]/projects/[projectId]/lifecycle',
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
    const parsed = parseOrgProjectLifecycleRequest(parsedBody.body);
    if (!parsed.ok) {
      return jsonError(400, parsed.error);
    }
    // Restoring an archived definition is new availability; archive and
    // delete are recovery and stay reachable with the rollout flag off.
    if (parsed.value.action === 'restore') {
      const growthDisabled = await requireOrgProjectsApiEnabled(
        authResult.user,
      );
      if (growthDisabled) {
        return growthDisabled;
      }
    }
    const { orgId, projectId } = await params;
    try {
      const detail = await applyLifecycle(
        authResult.user,
        projectId,
        parsed.value,
        orgId,
      );
      return Response.json(detail);
    } catch (error) {
      return trackedWorkspaceErrorResponse(error);
    }
  },
);
