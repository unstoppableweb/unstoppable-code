import { accountRoute } from '@/lib/observability/api-route';
import { getUserCreditsSummary } from '@/lib/billing/credits-summary-service';
import {
  billingErrorResponse,
  requireBillingApiEnabled,
} from '@/lib/billing/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';

export const GET = accountRoute(
  'billing/credits',
  async (request: Request): Promise<Response> => {
    // Cloud guests have a personal wallet too. This read is scoped exclusively
    // to the authenticated session; billing mutations keep their own gates.
    const authResult = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!authResult.ok) {
      return authResult.response;
    }
    const disabledResponse = await requireBillingApiEnabled(authResult.user);
    if (disabledResponse) {
      return disabledResponse;
    }

    try {
      const summary = await getUserCreditsSummary({
        id: authResult.user.id,
        externalId: authResult.user.externalId,
      });
      return Response.json(summary, {
        headers: { 'Cache-Control': 'private, no-store' },
      });
    } catch (error) {
      return billingErrorResponse(error);
    }
  },
);
