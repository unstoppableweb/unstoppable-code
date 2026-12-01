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

// Accept or decline a pending team invitation. A single PATCH carries the
// action so the invitee surface has one endpoint to drive both buttons.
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
        // `acceptIncomingInvite` validates the invitation, the email binding
        // and the organization in its own claim transaction. Joining no longer
        // depends on a paid plan, and a seat reservation left on an older
        // invitation is ignored.
        await acceptIncomingInvite(authResult.user, inviteId);
      } else {
        await declineIncomingInvite(authResult.user, inviteId);
      }
      return new Response(null, { status: 204 });
    } catch (error) {
      if (error instanceof InviteServiceError) {
        return jsonError(error.status, error.message);
      }
      // Keeps structured `TeamServiceError` details; anything else is rethrown
      // for a 500, exactly as before.
      return teamErrorResponse(error);
    }
  },
);
