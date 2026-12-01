import { listIngestJobs } from '@/lib/memory-explorer/ops-service';
import {
  invalidQueryResponse,
  readJobStatus,
  readLimit,
  requireEnabledMemoryExplorerAccess,
} from '@/lib/memory-explorer/route-support';
import { accountRoute } from '@/lib/observability/api-route';
import { teamErrorResponse } from '@/lib/teams/route-support';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const GET = accountRoute(
  'organizations/[orgId]/memory-explorer/jobs',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const { orgId } = await params;
    try {
      const access = await requireEnabledMemoryExplorerAccess(orgId);
      const url = new URL(request.url);
      const status = readJobStatus(url.searchParams);
      if (status === null) {
        return invalidQueryResponse('Invalid status');
      }
      return Response.json(
        await listIngestJobs(access.organizationId, {
          status,
          cursor: url.searchParams.get('cursor') ?? undefined,
          limit: readLimit(url.searchParams),
        }),
      );
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
