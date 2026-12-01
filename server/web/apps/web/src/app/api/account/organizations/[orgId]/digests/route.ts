import { annotateRequestError } from '@/lib/observability/request-context';
import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  DigestReadError,
  listOrgDigests,
} from '@/lib/digests/digest-read-service';
import {
  parseOnDemandDigestRequest,
  requireDigestsEnabled,
} from '@/lib/digests/route-support';
import { isDigestsEnabled } from '@/lib/feature-flags/digests';
import {
  DigestPreferencesError,
  requireEditableOrg,
} from '@/lib/digests/preferences-service';
import {
  DigestOnDemandConflictError,
  DigestInsufficientCreditsError,
  DigestSubjectIneligibleError,
  DigestSubjectNotFoundError,
  DigestUnbilledWorkLimitError,
  requestOnDemandDigest,
} from '@/lib/digests/digest-enqueue-service';

export const GET = accountRoute(
  'organizations/[orgId]/digests',
  async (request: Request, context: { params: Promise<{ orgId: string }> }) => {
    const gated = await requireDigestsEnabled('org-digest-list');
    if (gated) return gated;
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await listOrgDigests(auth.user.id, (await context.params).orgId),
      );
    } catch (error) {
      if (error instanceof DigestReadError) {
        return jsonError(error.status, error.message);
      }
      annotateRequestError(error);
      return jsonError(500, 'Failed to load digests');
    }
  },
);

export const POST = accountRoute(
  'organizations/[orgId]/digests',
  async (request: Request, context: { params: Promise<{ orgId: string }> }) => {
    const gated = await requireDigestsEnabled('org-digest-list');
    if (gated) return gated;
    if (!(await isDigestsEnabled('digest-generate'))) {
      return jsonError(503, 'Work Digest generation is disabled');
    }
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const orgId = (await context.params).orgId;
    const now = new Date();
    try {
      await requireEditableOrg(auth.user.id, orgId);
      const parsed = await parseOnDemandDigestRequest(request, now);
      if (parsed instanceof Response) return parsed;
      const result = await requestOnDemandDigest({
        subjectType: 'ORGANIZATION',
        subjectExternalId: orgId,
        requestedByUserId: auth.user.id,
        ...parsed,
        now,
      });
      return Response.json(result, {
        status:
          result.status === 'already_exists' ||
          result.status === 'publishing_disabled'
            ? 200
            : 202,
      });
    } catch (error) {
      if (error instanceof DigestPreferencesError) {
        return jsonError(error.status, error.message);
      }
      if (error instanceof DigestSubjectNotFoundError) {
        return jsonError(404, error.message);
      }
      if (
        error instanceof DigestSubjectIneligibleError ||
        error instanceof DigestOnDemandConflictError
      ) {
        return jsonError(409, error.message);
      }
      if (error instanceof DigestUnbilledWorkLimitError) {
        return jsonError(429, error.message);
      }
      // Typed envelope by design; see the account route for the rationale.
      if (error instanceof DigestInsufficientCreditsError) {
        return Response.json(
          {
            error: { code: 'insufficient_credits', message: error.message },
          },
          { status: 402 },
        );
      }
      // The route wrapper logs the cause once, on the terminal request line.
      annotateRequestError(error);
      return jsonError(500, 'Digest request failed');
    }
  },
);
