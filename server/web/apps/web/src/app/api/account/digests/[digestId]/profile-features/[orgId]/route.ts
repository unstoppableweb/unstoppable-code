import { annotateRequestError } from '@/lib/observability/request-context';
import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { requireDigestsEnabled } from '@/lib/digests/route-support';
import {
  DigestProfileError,
  setDigestProfileFeature,
} from '@/lib/digests/digest-profile-service';

interface RouteContext {
  params: Promise<{ digestId: string; orgId: string }>;
}

function mutate(
  featured: boolean,
): (request: Request, context: RouteContext) => Promise<Response> {
  return accountRoute(
    'digests/[digestId]/profile-features/[orgId]',
    async (request: Request, { params }: RouteContext): Promise<Response> => {
      const auth = await getCurrentSessionUser(request);
      if (!auth.ok) return auth.response;
      const gate = await requireDigestsEnabled('digest-list');
      if (gate) return gate;
      const { digestId, orgId } = await params;
      try {
        return Response.json(
          await setDigestProfileFeature({
            ownerUserId: auth.user.id,
            digestExternalId: digestId,
            organizationExternalId: orgId,
            featured,
          }),
        );
      } catch (error) {
        if (error instanceof DigestProfileError) {
          return jsonError(error.status, error.message);
        }
        annotateRequestError(error);
        return jsonError(500, 'Unable to update profile sharing');
      }
    },
  );
}

export const PUT = mutate(true);
export const DELETE = mutate(false);
