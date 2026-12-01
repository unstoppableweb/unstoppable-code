import {
  GITHUB_REPOSITORY_QUERY_MAX_LENGTH,
  parseReviewApprovalOwnerQuery,
} from '@canopy/protocol/settings';
import { v1Route } from '@/lib/observability/api-route';
import { listReviewApprovalRepositories } from '@/lib/github/review-approval-policy-service';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

/**
 * The repositories a code review approval policy can select, from the
 * owner's GitHub App installation. Not gated by the org-projects flag; the
 * service applies the review approvals flag.
 */
export const GET = v1Route(
  'github/review-approval-policy/repositories',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) return authResult.response;
    const params = new URL(request.url).searchParams;
    const owner = parseReviewApprovalOwnerQuery(params);
    if (owner === null) return jsonError(400, 'Choose an owner.');
    const cursor = params.get('cursor') ?? undefined;
    const query = params.get('q') ?? undefined;
    if (
      query !== undefined &&
      query.length > GITHUB_REPOSITORY_QUERY_MAX_LENGTH
    ) {
      return jsonError(
        400,
        `Search with at most ${GITHUB_REPOSITORY_QUERY_MAX_LENGTH} characters.`,
      );
    }
    try {
      return Response.json(
        await listReviewApprovalRepositories(authResult.user, owner, {
          ...(cursor !== undefined ? { cursor } : {}),
          ...(query !== undefined ? { query } : {}),
        }),
      );
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
