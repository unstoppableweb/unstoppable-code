import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { resolveFeedScope } from '@/lib/feed/feed-scope';
import { getWorktreeSummaryHistory } from '@/lib/feed/feed-service';

interface RouteContext {
  params: Promise<{ orgId: string; itemId: string }>;
}

function parseLimit(raw: string | null): number | undefined {
  if (raw === null) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export const GET = accountRoute(
  'organizations/[orgId]/feed/item/[itemId]/summary-history',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { orgId, itemId } = await params;
    const url = new URL(request.url);
    const teamId = url.searchParams.get('teamId');
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const limit = parseLimit(url.searchParams.get('limit'));

    try {
      const scope = await resolveFeedScope(authResult.user.id, orgId, teamId);
      const history = await getWorktreeSummaryHistory(scope, itemId, {
        cursor,
        limit,
      });
      if (!history) {
        return jsonError(404, 'Timeline item not found');
      }
      return Response.json(history);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
