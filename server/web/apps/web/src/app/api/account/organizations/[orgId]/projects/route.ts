import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody, teamErrorResponse } from '@/lib/teams/route-support';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { parseCreateOrgProjectsRequest } from '@/lib/tracked-workspaces/request-parsers';
import {
  parseListQuery,
  requireOrgProjectsApiEnabled,
  trackedWorkspaceErrorResponse,
} from '@/lib/tracked-workspaces/route-support';
import { verifyRepositoryInInstallation } from '@/lib/tracked-workspaces/repository-verification';
import { createOrganizationProjects } from '@/lib/tracked-workspaces/tracked-workspace-mutations';
import { listOrganizationProjects } from '@/lib/tracked-workspaces/tracked-workspace-service';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

/** Bodies carry at most 32 repositories and 500 grants; 256 KiB is generous. */
const MAX_CREATE_BODY_BYTES = 256 * 1024;

export const GET = accountRoute(
  'organizations/[orgId]/projects',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const searchParams = new URL(request.url).searchParams;
    const view = searchParams.get('view') ?? 'member';
    const disabled = await requireOrgProjectsApiEnabled(authResult.user, {
      growth: view === 'member',
    });
    if (disabled) {
      return disabled;
    }
    if (view !== 'member' && view !== 'management') {
      return jsonError(400, 'view must be member or management');
    }
    const query = parseListQuery(searchParams);
    if (!query.ok) {
      return query.response;
    }
    const { orgId } = await params;
    try {
      const page =
        view === 'management'
          ? await listOrganizationProjects(
              authResult.user,
              orgId,
              'management',
              query.value,
            )
          : await listOrganizationProjects(
              authResult.user,
              orgId,
              'member',
              query.value,
            );
      return Response.json(page);
    } catch (error) {
      return trackedWorkspaceErrorResponse(error);
    }
  },
);

export const POST = accountRoute(
  'organizations/[orgId]/projects',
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
      maxBytes: MAX_CREATE_BODY_BYTES,
    });
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const parsed = parseCreateOrgProjectsRequest(parsedBody.body);
    if (!parsed.ok) {
      return jsonError(400, parsed.error);
    }
    const { orgId } = await params;
    try {
      const result = await createOrganizationProjects(
        authResult.user,
        orgId,
        parsed.value,
        { verifyRepository: verifyRepositoryInInstallation },
      );
      return Response.json(result, { status: 201 });
    } catch (error) {
      if (error instanceof TeamServiceError) {
        return teamErrorResponse(error);
      }
      return trackedWorkspaceErrorResponse(error);
    }
  },
);
