import { annotateRequestError } from '@/lib/observability/request-context';
import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  DigestReadError,
  getUserDigest,
  rotateUserDigestShareSlug,
  setUserDigestSharing,
} from '@/lib/digests/digest-read-service';
import {
  parseDigestShareUpdate,
  requireDigestsEnabled,
} from '@/lib/digests/route-support';

export const GET = accountRoute(
  'digests/[digestId]',
  async (
    request: Request,
    context: { params: Promise<{ digestId: string }> },
  ) => {
    const gated = await requireDigestsEnabled('digest-detail');
    if (gated) return gated;
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await getUserDigest(auth.user.id, (await context.params).digestId),
      );
    } catch (error) {
      if (error instanceof DigestReadError) {
        return jsonError(error.status, error.message);
      }
      annotateRequestError(error);
      return jsonError(500, 'Failed to load digest');
    }
  },
);

export const PATCH = accountRoute(
  'digests/[digestId]',
  async (
    request: Request,
    context: { params: Promise<{ digestId: string }> },
  ) => {
    const gated = await requireDigestsEnabled('digest-detail-share');
    if (gated) return gated;
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { digestId } = await context.params;
    try {
      const update = await parseDigestShareUpdate(request);
      if (!update) return jsonError(400, 'Invalid sharing update');
      if (update.action === 'rotate') {
        return Response.json(
          await rotateUserDigestShareSlug(auth.user.id, digestId),
        );
      }
      return Response.json(
        await setUserDigestSharing(
          auth.user.id,
          digestId,
          update.sharingEnabled,
        ),
      );
    } catch (error) {
      return error instanceof DigestReadError
        ? jsonError(error.status, error.message)
        : jsonError(400, 'Invalid sharing update');
    }
  },
);
