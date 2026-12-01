import { listSearchLog } from '@/lib/memory-explorer/ops-service';
import {
  readLimit,
  requireEnabledMemoryExplorerAccess,
} from '@/lib/memory-explorer/route-support';
import { accountRoute } from '@/lib/observability/api-route';
import { teamErrorResponse } from '@/lib/teams/route-support';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const GET = accountRoute(
  'organizations/[orgId]/memory-explorer/search-log',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const { orgId } = await params;
    try {
      const access = await requireEnabledMemoryExplorerAccess(orgId);
      const url = new URL(request.url);
      return Response.json(
        await listSearchLog(access.organizationId, {
          cursor: url.searchParams.get('cursor') ?? undefined,
          limit: readLimit(url.searchParams),
        }),
      );
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
