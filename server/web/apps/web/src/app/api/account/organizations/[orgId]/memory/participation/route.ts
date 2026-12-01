import { accountRoute } from '@/lib/observability/api-route';
import { listMemoryParticipation } from '@/lib/memory/participation-service';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const GET = accountRoute(
  'organizations/[orgId]/memory/participation',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { orgId } = await params;
    try {
      const participation = await listMemoryParticipation(
        authResult.user,
        orgId,
      );
      return Response.json(participation);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
