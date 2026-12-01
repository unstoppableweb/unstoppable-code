import { accountRoute } from '@/lib/observability/api-route';
import { listSharedPipelinesByMember } from '@/lib/pipelines/pipeline-service';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';

interface RouteContext {
  params: Promise<{ orgId: string; memberId: string }>;
}

function parseLimit(raw: string | null): number | undefined {
  if (raw === null) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export const GET = accountRoute(
  'organizations/[orgId]/members/[memberId]/pipelines',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const apiUser = await getCanopyApiUserForWebSession(request);
    if (!apiUser) {
      return jsonError(401, 'Unauthorized');
    }

    const { orgId, memberId } = await params;
    const url = new URL(request.url);
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const limit = parseLimit(url.searchParams.get('limit'));
    try {
      const { items, nextCursor } = await listSharedPipelinesByMember(
        apiUser,
        orgId,
        memberId,
        { cursor, limit },
      );
      return Response.json({ data: items, nextCursor });
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
