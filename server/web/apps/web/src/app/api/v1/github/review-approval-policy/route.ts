import {
  ReviewApprovalPolicyUpdateInputSchema,
  parseReviewApprovalOwnerQuery,
} from '@canopy/protocol/settings';
import { v1Route } from '@/lib/observability/api-route';
import {
  readReviewApprovalPolicy,
  updateReviewApprovalPolicy,
} from '@/lib/github/review-approval-policy-service';
import { parseJsonBody, teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

/**
 * The code review approval policy of an organization
 * (`owner=organization&organizationId=<id>`) or the signed-in person
 * (`owner=personal`). Thin: the service authorizes and validates.
 */
export const GET = v1Route(
  'github/review-approval-policy',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) return authResult.response;
    const owner = parseReviewApprovalOwnerQuery(
      new URL(request.url).searchParams,
    );
    if (owner === null) return jsonError(400, 'Choose an owner.');
    try {
      return Response.json(
        await readReviewApprovalPolicy(authResult.user, owner),
      );
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);

/** Save the whole policy; the body carries the owner. */
export const PATCH = v1Route(
  'github/review-approval-policy',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) return authResult.response;
    const parsedBody = await parseJsonBody(request, { maxBytes: 64 * 1024 });
    if (!parsedBody.ok) return parsedBody.response;
    const input = ReviewApprovalPolicyUpdateInputSchema.safeParse(
      parsedBody.body,
    );
    if (!input.success) {
      return Response.json(
        { error: "Couldn't save these settings.", code: 'invalid_input' },
        { status: 400 },
      );
    }
    try {
      return Response.json(
        await updateReviewApprovalPolicy(authResult.user, input.data),
      );
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
