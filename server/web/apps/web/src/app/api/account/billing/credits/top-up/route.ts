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

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Read a numeric `amountUsd` off a parsed JSON body, else `undefined`. */
function readAmountUsd(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || !('amountUsd' in body)) {
    return undefined;
  }
  return body.amountUsd;
}

export const POST = accountRoute(
  'billing/credits/top-up',
  async (request: Request): Promise<Response> => {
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

    try {
      const amountUsd = assertValidTopUpAmountUsd(readAmountUsd(parsed.body));
      const result = await chargeTopUp({
        owner: { userId: authResult.user.id },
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
