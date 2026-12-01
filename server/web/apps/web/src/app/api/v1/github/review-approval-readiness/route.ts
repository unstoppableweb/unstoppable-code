import { parseReviewApprovalReadinessQuery } from '@canopy/protocol/settings';
import { v1Route } from '@/lib/observability/api-route';
import { getReviewApprovalReadiness } from '@/lib/github/review-approval-readiness';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

/**
 * Whether the signed-in person's passing code reviews can approve pull
 * requests in one repository under a run owner
 * (`runOwner=personal|org:<id>&repoOwner=<login>&repoName=<name>`). Thin: the
 * service decides. Every refusal it can express is a 200 with a state.
 */
export const GET = v1Route(
  'github/review-approval-readiness',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) return authResult.response;
    const input = parseReviewApprovalReadinessQuery(
      new URL(request.url).searchParams,
    );
    if (input === null) return jsonError(400, 'Choose a repository.');
    const readiness = await getReviewApprovalReadiness({
      actor: authResult.user,
      runOwner: input.runOwner,
      repo: { owner: input.repoOwner, name: input.repoName },
    });
    return Response.json(readiness, {
      headers: { 'Cache-Control': 'no-store' },
    });
  },
);
