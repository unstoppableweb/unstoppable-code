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
      if (error instanceof DigestProfileError) {
        return jsonError(error.status, error.message);
      }
      annotateRequestError(error);
      return jsonError(500, 'Failed to load profile digests');
    }
  },
);
