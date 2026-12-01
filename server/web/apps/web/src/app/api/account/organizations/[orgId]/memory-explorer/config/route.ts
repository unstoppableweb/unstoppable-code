import { getConfigSnapshot } from '@/lib/memory-explorer/ops-service';
import { requireEnabledMemoryExplorerAccess } from '@/lib/memory-explorer/route-support';
import { accountRoute } from '@/lib/observability/api-route';
import { teamErrorResponse } from '@/lib/teams/route-support';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const GET = accountRoute(
  'organizations/[orgId]/memory-explorer/config',
  async (_request: Request, { params }: RouteContext): Promise<Response> => {
    const { orgId } = await params;
    try {
      const access = await requireEnabledMemoryExplorerAccess(orgId);
      return Response.json(await getConfigSnapshot(access.organizationId));
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
