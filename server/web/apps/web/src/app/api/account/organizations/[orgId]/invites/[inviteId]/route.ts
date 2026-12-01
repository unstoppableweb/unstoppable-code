import { accountRoute } from '@/lib/observability/api-route';
import {
  InviteServiceError,
  revokeOrganizationInvite,
} from '@/lib/invite-service';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

// Cleanup remains available when invite links are disabled, as on the account route.
export const DELETE = accountRoute(
  'organizations/[orgId]/invites/[inviteId]',
  async (
    request: Request,
    { params }: { params: Promise<{ orgId: string; inviteId: string }> },
  ): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) return authResult.response;
    const { orgId, inviteId } = await params;
    try {
      await revokeOrganizationInvite(authResult.user, orgId, inviteId);
      return new Response(null, { status: 204 });
    } catch (error) {
      if (
        error instanceof InviteServiceError ||
        error instanceof TeamServiceError
      ) {
        return jsonError(error.status, error.message);
      }
      throw error;
    }
  },
);
