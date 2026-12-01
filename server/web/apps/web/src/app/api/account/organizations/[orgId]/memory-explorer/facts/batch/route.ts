import {
  getFactDetails,
  MAX_FACT_DETAIL_BATCH,
} from '@/lib/memory-explorer/facts-service';
import {
  invalidQueryResponse,
  requireEnabledMemoryExplorerAccess,
} from '@/lib/memory-explorer/route-support';
import { accountRoute } from '@/lib/observability/api-route';
import { teamErrorResponse } from '@/lib/teams/route-support';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const GET = accountRoute(
  'organizations/[orgId]/memory-explorer/facts/batch',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const { orgId } = await params;
    try {
      const access = await requireEnabledMemoryExplorerAccess(orgId);
      const url = new URL(request.url);
      const ids = (url.searchParams.get('ids') ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
      if (ids.length === 0) {
        return invalidQueryResponse('Missing ids');
      }
      if (ids.length > MAX_FACT_DETAIL_BATCH) {
        return invalidQueryResponse('Too many ids');
      }
      return Response.json({
        facts: await getFactDetails(access.organizationId, ids),
      });
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
