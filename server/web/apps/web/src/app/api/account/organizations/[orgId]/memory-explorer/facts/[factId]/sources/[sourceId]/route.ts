import { requireEnabledMemoryExplorerAccess } from '@/lib/memory-explorer/route-support';
import { getFactSourceTranscript } from '@/lib/memory-explorer/transcript-service';
import { accountRoute } from '@/lib/observability/api-route';
import { teamErrorResponse } from '@/lib/teams/route-support';

interface RouteContext {
  params: Promise<{ orgId: string; factId: string; sourceId: string }>;
}

export const GET = accountRoute(
  'organizations/[orgId]/memory-explorer/facts/[factId]/sources/[sourceId]',
  async (_request: Request, { params }: RouteContext): Promise<Response> => {
    const { orgId, factId, sourceId } = await params;
    try {
      const access = await requireEnabledMemoryExplorerAccess(orgId);
      return Response.json(
        await getFactSourceTranscript(access.organizationId, factId, sourceId),
      );
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
