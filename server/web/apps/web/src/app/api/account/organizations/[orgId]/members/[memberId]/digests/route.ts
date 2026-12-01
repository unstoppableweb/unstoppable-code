import { annotateRequestError } from '@/lib/observability/request-context';
import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { requireDigestsEnabled } from '@/lib/digests/route-support';
import {
  DigestProfileError,
  listMemberProfileDigests,
} from '@/lib/digests/digest-profile-service';

interface RouteContext {
  params: Promise<{ orgId: string; memberId: string }>;
}

/**
 * `GET /api/account/organizations/:orgId/members/:memberId/digests` — the
 * digest rows a viewer may see on a member's organization profile.
 *
 * The digest gate applies: the route is unreachable while `digest-list` is
 * off. Authentication runs first.
 *
 * All subject/viewer authorization is delegated to
 * `listMemberProfileDigests`: viewer and subject must be current members of the
 * same non-deleted org, the subject's own request returns their complete
 * archive, and any other viewer gets only READY rows explicitly featured for
 * THIS organization. Every authorization failure surfaces as a 404 so the
 * response cannot distinguish "not featured" from "no such member".
 */
export const GET = accountRoute(
  'organizations/[orgId]/members/[memberId]/digests',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const digestGate = await requireDigestsEnabled('digest-list');
    if (digestGate) return digestGate;
    const { orgId, memberId } = await params;
    try {
      return Response.json({
        items: await listMemberProfileDigests({
          viewerUserId: auth.user.id,
          organizationExternalId: orgId,
          memberExternalId: memberId,
        }),
      });
    } catch (error) {
      // A generic 500 body: the service's own messages are safe, but an
      // unexpected error's are not.
      if (error instanceof DigestProfileError) {
        return jsonError(error.status, error.message);
      }
      annotateRequestError(error);
      return jsonError(500, 'Failed to load profile digests');
    }
  },
);
