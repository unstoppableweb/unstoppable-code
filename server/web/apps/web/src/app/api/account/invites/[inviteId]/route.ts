import { accountRoute } from '@/lib/observability/api-route';
import { InviteServiceError, revokeInvite } from '@/lib/invite-service';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

// Revocation is intentionally NOT gated on the invite-links feature flag:
// when the kill switch is off, inviters must still be able to clean up and
// invalidate links they already created.
export const DELETE = accountRoute(
  'invites/[inviteId]',
  async (
    request: Request,
    { params }: { params: Promise<{ inviteId: string }> },
  ): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);

    if (!authResult.ok) {
      return authResult.response;
    }

    const { inviteId } = await params;

    try {
      await revokeInvite(authResult.user, inviteId);
      return new Response(null, { status: 204 });
    } catch (error) {
      if (error instanceof InviteServiceError) {
        return jsonError(error.status, error.message);
      }

      throw error;
    }
  },
);
