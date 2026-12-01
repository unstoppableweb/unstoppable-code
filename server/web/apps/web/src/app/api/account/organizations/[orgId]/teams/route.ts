import { accountRoute } from '@/lib/observability/api-route';
import { createSubTeam } from '@/lib/teams/team-service';
import {
  parseJsonBody,
  readString,
  teamErrorResponse,
} from '@/lib/teams/route-support';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const POST = accountRoute(
  'organizations/[orgId]/teams',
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

    const { orgId } = await params;
    try {
      const detail = await createSubTeam(authResult.user, orgId, {
        name: name ?? '',
      });
      return Response.json(detail, { status: 201 });
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
