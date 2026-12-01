import { accountRoute } from '@/lib/observability/api-route';
import { parseChargePageOpts } from '@/lib/billing/charge-history-service';
import { getUserLedgerPage } from '@/lib/billing/ledger-history-service';
import {
  billingErrorResponse,
  requireBillingApiEnabled,
} from '@/lib/billing/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';

export const GET = accountRoute(
  'billing/credits/ledger',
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
      const page = await getUserLedgerPage(
        { userId: authResult.user.id },
        authResult.user.email,
        parseChargePageOpts(url.searchParams),
      );
      return Response.json(page);
    } catch (error) {
      return billingErrorResponse(error);
    }
  },
);
