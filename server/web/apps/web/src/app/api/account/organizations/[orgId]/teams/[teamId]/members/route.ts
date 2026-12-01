import { accountRoute } from '@/lib/observability/api-route';
import { setSubTeamMembership } from '@/lib/teams/team-service';
import { parseJsonBody, teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

interface RouteContext {
  params: Promise<{ orgId: string; teamId: string }>;
}

function extractMemberUserIds(body: unknown): string[] | null {
  if (typeof body !== 'object' || body === null || !('memberUserIds' in body)) {
    return null;
  }
  const value: unknown = (body as Record<string, unknown>).memberUserIds;
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string')) {
    return null;
  }
  return value;
}

export const PUT = accountRoute(
  'organizations/[orgId]/teams/[teamId]/members',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) {
      return parsed.response;
    }

    const memberUserIds = extractMemberUserIds(parsed.body);
    if (memberUserIds === null) {
      return jsonError(400, 'memberUserIds must be an array of member ids');
    }

    const { orgId, teamId } = await params;
    try {
      const detail = await setSubTeamMembership(
        authResult.user,
        orgId,
        teamId,
        memberUserIds,
      );
      return Response.json(detail);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
