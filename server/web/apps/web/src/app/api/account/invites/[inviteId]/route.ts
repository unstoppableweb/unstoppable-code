import { accountRoute } from '@/lib/observability/api-route';
import { InviteServiceError, revokeInvite } from '@/lib/invite-service';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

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
