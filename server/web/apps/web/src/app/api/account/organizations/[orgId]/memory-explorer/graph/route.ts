import { getEntityGraph } from '@/lib/memory-explorer/graph-service';
import {
  invalidQueryResponse,
  readDate,
  readLimit,
  requireEnabledMemoryExplorerAccess,
} from '@/lib/memory-explorer/route-support';
import { accountRoute } from '@/lib/observability/api-route';
import { teamErrorResponse } from '@/lib/teams/route-support';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const GET = accountRoute(
  'organizations/[orgId]/memory-explorer/graph',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const { orgId } = await params;
    try {
      const access = await requireEnabledMemoryExplorerAccess(orgId);
      const url = new URL(request.url);
      // `q` searches entity names; dates and liveness use the same semantics
      // as the facts route (day-granularity `to` is end-of-day inclusive).
      const q = url.searchParams.get('q')?.trim();
      const from = readDate(url.searchParams, 'from');
      const to = readDate(url.searchParams, 'to', 'end');
      const liveness = url.searchParams.get('liveness') ?? undefined;
      if (from === null || to === null) {
        return invalidQueryResponse('Invalid date filter');
      }
      if (
        liveness !== undefined &&
        liveness !== 'live' &&
        liveness !== 'superseded' &&
        liveness !== 'all'
      ) {
        return invalidQueryResponse('Invalid liveness');
      }
      return Response.json(
        await getEntityGraph(access.organizationId, {
          limit: readLimit(url.searchParams),
          liveness,
          from,
          to,
          ...(q === undefined || q.length === 0 ? {} : { q }),
        }),
      );
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
