import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import { parseUpdateOrgProjectRequest } from '@/lib/tracked-workspaces/request-parsers';
import {
  ORG_PROJECT_SMALL_BODY_MAX_BYTES,
  requireOrgProjectsApiEnabled,
  trackedWorkspaceErrorResponse,
} from '@/lib/tracked-workspaces/route-support';
import {
  AuthorizedOrgProjectDetailLoadError,
  loadAuthorizedOrgProjectDetail,
} from '@/lib/tracked-workspaces/authorized-org-project';
import { updateProject } from '@/lib/tracked-workspaces/tracked-workspace-mutations';

interface RouteContext {
  params: Promise<{ orgId: string; projectId: string }>;
}

export const GET = accountRoute(
  'organizations/[orgId]/projects/[projectId]',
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
    const { orgId, projectId } = await params;
    try {
      const detail = await loadAuthorizedOrgProjectDetail(
        authResult.user,
        orgId,
        projectId,
      );
      if (detail === null) return jsonError(404, 'Project not found');
      return Response.json(detail);
    } catch (error) {
      if (error instanceof AuthorizedOrgProjectDetailLoadError) {
        return trackedWorkspaceErrorResponse(error.originalError);
      }
      throw error;
    }
  },
);

export const PATCH = accountRoute(
  'organizations/[orgId]/projects/[projectId]',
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
    const parsed = parseUpdateOrgProjectRequest(parsedBody.body);
    if (!parsed.ok) {
      return jsonError(400, parsed.error);
    }
    const { orgId, projectId } = await params;
    try {
      const detail = await updateProject(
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
