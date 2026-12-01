import { accountRoute } from '@/lib/observability/api-route';
import { getUserBillingSummary } from '@/lib/billing/billing-summary-service';
import { requireBillingApiEnabled } from '@/lib/billing/route-support';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';

export const GET = accountRoute(
  'billing',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const disabledResponse = await requireBillingApiEnabled(authResult.user);
    if (disabledResponse) {
      return disabledResponse;
    }

    try {
      const summary = await getUserBillingSummary({
        id: authResult.user.id,
        externalId: authResult.user.externalId,
      });
      return Response.json(summary);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
