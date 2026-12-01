import { accountRoute } from '@/lib/observability/api-route';
import { listIncomingInvitesForUser } from '@/lib/invite-service';
import { getCurrentSessionUser } from '@/lib/session-user';

export const GET = accountRoute(
  'organizations/invitations',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const invitations = await listIncomingInvitesForUser(authResult.user);
    return Response.json({ invitations });
  },
);
