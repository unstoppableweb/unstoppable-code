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

// The explicit return type is the INSTANTIATED handler, not
// `ReturnType<typeof accountRoute>`: the factory is generic over the route's
// `context` argument, and naming the bare `ReturnType` erases that
// instantiation back to `unknown[]`, which no longer accepts `RouteContext`.
function mutate(
  featured: boolean,
): (request: Request, context: RouteContext) => Promise<Response> {
  return accountRoute(
    'digests/[digestId]/profile-features/[orgId]',
    async (request: Request, { params }: RouteContext): Promise<Response> => {
      // Authentication runs FIRST, matching every sibling account route
      // (including `organizations/[orgId]/members/[memberId]/digests`). With
      // the flag checked first, an unauthenticated caller got 404 while the
      // flag was off and 401 once it was on — which makes the rollout state of
      // `canopy-digests-enabled` readable without a session. Answering 401
      // before the feature is consulted keeps the flag invisible to anyone who
      // has not authenticated.
      const auth = await getCurrentSessionUser(request);
      if (!auth.ok) return auth.response;
      // `digest-list` — the SAME surface that gates the profile-feature reads
      // this route grants and revokes (the member-profile tab, its list API,
      // the featured detail page) and the owner page that renders the toggle.
      //
      // It was `digest-detail-share`, which gates the unrelated anonymous
      // share link. Because surface keys bucket independently, `digest-list`
      // on with `digest-detail-share` off left members able to READ a featured
      // digest while the owner got a 404 trying to DELETE the feature row —
      // a grant that cannot be withdrawn. A revocation path must never be
      // gated more tightly than the access it revokes.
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
