import { accountRoute } from '@/lib/observability/api-route';
import { scheduleFormerMemberCloudProjectArchive } from '@/lib/cloud/cloud-former-member-archive';
import { leaveOrganization } from '@/lib/teams/team-service';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const POST = accountRoute(
  'organizations/[orgId]/leave',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { orgId } = await params;
    try {
      await leaveOrganization(authResult.user, orgId, {
        onMemberRemoved: scheduleFormerMemberCloudProjectArchive,
      });
      return new Response(null, { status: 204 });
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
