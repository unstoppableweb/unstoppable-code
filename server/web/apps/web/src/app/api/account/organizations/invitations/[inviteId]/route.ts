import { accountRoute } from '@/lib/observability/api-route';
import {
  InviteServiceError,
  acceptIncomingInvite,
  declineIncomingInvite,
} from '@/lib/invite-service';
import {
  parseJsonBody,
  readString,
  teamErrorResponse,
} from '@/lib/teams/route-support';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

interface RouteContext {
  params: Promise<{ inviteId: string }>;
}

export const PATCH = accountRoute(
  'organizations/invitations/[inviteId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) {
      return parsed.response;
    }

    const action = readString(parsed.body, 'action');
    if (action !== 'accept' && action !== 'decline') {
      return jsonError(400, 'action must be "accept" or "decline"');
    }

    const { inviteId } = await params;

    try {
      if (action === 'accept') {
        await acceptIncomingInvite(authResult.user, inviteId);
      } else {
        await declineIncomingInvite(authResult.user, inviteId);
      }
      return new Response(null, { status: 204 });
    } catch (error) {
      if (error instanceof InviteServiceError) {
        return jsonError(error.status, error.message);
      }
      return teamErrorResponse(error);
    }
  },
);
