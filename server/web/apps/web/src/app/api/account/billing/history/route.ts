import { accountRoute } from '@/lib/observability/api-route';
import {
  getUserChargeHistory,
  parseChargePageOpts,
} from '@/lib/billing/charge-history-service';
import { requireBillingApiEnabled } from '@/lib/billing/route-support';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';

export const GET = accountRoute(
  'billing/history',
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
      const url = new URL(request.url);
      const page = await getUserChargeHistory(
        { id: authResult.user.id },
        parseChargePageOpts(url.searchParams),
      );
      return Response.json(page);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
