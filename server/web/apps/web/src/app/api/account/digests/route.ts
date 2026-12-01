import { annotateRequestError } from '@/lib/observability/request-context';
import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { listUserDigests } from '@/lib/digests/digest-read-service';
import {
  parseOnDemandDigestRequest,
  requireDigestsEnabled,
} from '@/lib/digests/route-support';
import { isDigestsEnabled } from '@/lib/feature-flags/digests';
import {
  DigestOnDemandConflictError,
  DigestInsufficientCreditsError,
  DigestSubjectIneligibleError,
  DigestSubjectNotFoundError,
  DigestUnbilledWorkLimitError,
  requestOnDemandDigest,
} from '@/lib/digests/digest-enqueue-service';

export const GET = accountRoute('digests', async (request: Request) => {
  const gated = await requireDigestsEnabled('digest-list');
  if (gated) return gated;
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  return Response.json(await listUserDigests(auth.user.id));
});

export const POST = accountRoute('digests', async (request: Request) => {
  const gated = await requireDigestsEnabled('digest-list');
  if (gated) return gated;
  if (!(await isDigestsEnabled('digest-generate'))) {
    return jsonError(503, 'Work Digest generation is disabled');
  }
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  const now = new Date();
  const parsed = await parseOnDemandDigestRequest(request, now);
  if (parsed instanceof Response) return parsed;
  try {
    const result = await requestOnDemandDigest({
      subjectType: 'USER',
      subjectExternalId: auth.user.externalId,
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
    // Deliberately the typed `{ error: { code, message } }` envelope rather than
    // `jsonError`'s `{ error: string }`: 402 carries a machine-readable `code`
    // across every surface that meters AI credits, matching `/api/cloud/*`.
    // `readErrorMessage` in `digest-request-form.tsx` reads BOTH shapes so this
    // does not degrade to the generic fallback.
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
});
