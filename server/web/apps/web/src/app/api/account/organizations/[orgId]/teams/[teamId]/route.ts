import { accountRoute } from '@/lib/observability/api-route';
import { deleteSubTeam, renameSubTeam } from '@/lib/teams/team-service';
import {
  parseJsonBody,
  readString,
  teamErrorResponse,
} from '@/lib/teams/route-support';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

interface RouteContext {
  params: Promise<{ orgId: string; teamId: string }>;
}

export const PATCH = accountRoute(
  'organizations/[orgId]/teams/[teamId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) {
      return parsed.response;
    }

    const name = readString(parsed.body, 'name');
    if (name === null) {
      return jsonError(400, 'name must be a string');
    }

    const { orgId, teamId } = await params;
    try {
      const detail = await renameSubTeam(authResult.user, orgId, teamId, {
        name: name ?? '',
      });
      return Response.json(detail);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);

export const DELETE = accountRoute(
  'organizations/[orgId]/teams/[teamId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { orgId, teamId } = await params;
    try {
      const detail = await deleteSubTeam(authResult.user, orgId, teamId);
      return Response.json(detail);
    } catch (error) {
      // Same reason as the org delete: this path clears `Restrict` FKs too.
      return teamErrorResponse(error, { organizationId: orgId });
    }
  },
);
