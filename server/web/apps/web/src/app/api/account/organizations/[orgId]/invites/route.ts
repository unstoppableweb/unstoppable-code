import { accountRoute } from '@/lib/observability/api-route';
import { isInviteLinksEnabledForBrowserUser } from '@/lib/feature-flags/invites';
import {
  InviteServiceError,
  listOpenOrganizationInvites,
} from '@/lib/invite-service';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

/** Open outgoing invitations for the selected organization, scoped by the service. */
export const GET = accountRoute(
  'organizations/[orgId]/invites',
  async (
    request: Request,
    { params }: { params: Promise<{ orgId: string }> },
  ): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) return authResult.response;

    if (!(await isInviteLinksEnabledForBrowserUser(authResult.user))) {
      return Response.json({ items: [], nextCursor: null, enabled: false });
    }

    const { orgId } = await params;
    const query = new URL(request.url).searchParams;
    const limit = query.get('limit');
    try {
      const page = await listOpenOrganizationInvites(authResult.user, orgId, {
        cursor: query.get('cursor'),
        ...(limit === null ? {} : { limit: Number(limit) }),
      });
      return Response.json({ ...page, enabled: true });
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
