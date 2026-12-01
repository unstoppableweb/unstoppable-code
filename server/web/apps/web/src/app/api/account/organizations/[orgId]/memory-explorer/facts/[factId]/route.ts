import { getFactDetail } from '@/lib/memory-explorer/facts-service';
import { requireEnabledMemoryExplorerAccess } from '@/lib/memory-explorer/route-support';
import { accountRoute } from '@/lib/observability/api-route';
import { teamErrorResponse } from '@/lib/teams/route-support';

interface RouteContext {
  params: Promise<{ orgId: string; factId: string }>;
}

export const GET = accountRoute(
  'organizations/[orgId]/memory-explorer/facts/[factId]',
  async (_request: Request, { params }: RouteContext): Promise<Response> => {
    const { orgId, factId } = await params;
    try {
      const access = await requireEnabledMemoryExplorerAccess(orgId);
      return Response.json(await getFactDetail(access.organizationId, factId));
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
