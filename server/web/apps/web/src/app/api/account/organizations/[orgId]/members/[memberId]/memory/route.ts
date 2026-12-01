import { accountRoute } from '@/lib/observability/api-route';
import { setMemoryParticipation } from '@/lib/memory/participation-service';
import { parseJsonBody, teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

interface RouteContext {
  params: Promise<{ orgId: string; memberId: string }>;
}

function readEnabled(body: unknown): boolean | null {
  if (
    typeof body !== 'object' ||
    body === null ||
    !('enabled' in body) ||
    typeof body.enabled !== 'boolean'
  ) {
    return null;
  }
  return body.enabled;
}

export const PATCH = accountRoute(
  'organizations/[orgId]/members/[memberId]/memory',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) {
      return parsed.response;
    }
    const enabled = readEnabled(parsed.body);
    if (enabled === null) {
      return jsonError(400, 'enabled must be a boolean');
    }

    const { orgId, memberId } = await params;
    try {
      const participation = await setMemoryParticipation(
        authResult.user,
        orgId,
        memberId,
        { enabled },
      );
      return Response.json(participation);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
