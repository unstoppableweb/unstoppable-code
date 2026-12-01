import { annotateRequestError } from '@/lib/observability/request-context';
import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  DigestReadError,
  getOrgDigest,
  rotateOrgDigestShareSlug,
  setOrgDigestSharing,
} from '@/lib/digests/digest-read-service';
import {
  parseDigestShareUpdate,
  requireDigestsEnabled,
} from '@/lib/digests/route-support';

export const GET = accountRoute(
  'organizations/[orgId]/digests/[digestId]',
  async (
    request: Request,
    context: { params: Promise<{ orgId: string; digestId: string }> },
  ) => {
    const gated = await requireDigestsEnabled('org-digest-detail');
    if (gated) return gated;
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const params = await context.params;
    try {
      return Response.json(
        await getOrgDigest(auth.user.id, params.orgId, params.digestId),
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
  'organizations/[orgId]/digests/[digestId]',
  async (
    request: Request,
    context: { params: Promise<{ orgId: string; digestId: string }> },
  ) => {
    const gated = await requireDigestsEnabled('org-digest-detail-share');
    if (gated) return gated;
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { orgId, digestId } = await context.params;
    try {
      const update = await parseDigestShareUpdate(request);
      if (!update) return jsonError(400, 'Invalid sharing update');
      if (update.action === 'rotate') {
        return Response.json(
          await rotateOrgDigestShareSlug(auth.user.id, orgId, digestId),
        );
      }
      return Response.json(
        await setOrgDigestSharing(
          auth.user.id,
          orgId,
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
