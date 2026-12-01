import { topUpRequestOptions } from '@/lib/billing/top-up-request';
import { accountRoute } from '@/lib/observability/api-route';
import {
  billingErrorResponse,
  requireBillingApiEnabled,
} from '@/lib/billing/route-support';
import {
  assertValidTopUpAmountUsd,
  chargeTopUp,
} from '@/lib/billing/top-up-service';
import { getCurrentSessionUser } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import { requireMembership, TeamServiceError } from '@/lib/teams/team-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

function readAmountUsd(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || !('amountUsd' in body)) {
    return undefined;
  }
  return body.amountUsd;
}

export const POST = accountRoute(
  'organizations/[orgId]/billing/credits/top-up',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const disabledResponse = await requireBillingApiEnabled(authResult.user);
    if (disabledResponse) {
      return disabledResponse;
    }

    const parsed = await parseJsonBody(request);
    if (!parsed.ok) {
      return parsed.response;
    }

    const { orgId } = await params;
    try {
      const membership = await requireMembership(authResult.user.id, orgId);
      if (membership.role !== 'OWNER') {
        throw new TeamServiceError(
          403,
          'Only organization owners can manage billing',
        );
      }
      const amountUsd = assertValidTopUpAmountUsd(readAmountUsd(parsed.body));
      const result = await chargeTopUp({
        owner: { organizationId: membership.orgId },
        amountUsd,
        transactionType: 'PURCHASE',
        ...topUpRequestOptions(parsed.body),
      });
      return Response.json(result);
    } catch (error) {
      return billingErrorResponse(error);
    }
  },
);
