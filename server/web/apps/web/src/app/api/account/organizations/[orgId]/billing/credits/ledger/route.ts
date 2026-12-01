import { accountRoute } from '@/lib/observability/api-route';
import { parseChargePageOpts } from '@/lib/billing/charge-history-service';
import { getOrgLedgerPage } from '@/lib/billing/ledger-history-service';
import {
  billingErrorResponse,
  requireBillingApiEnabled,
} from '@/lib/billing/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const GET = accountRoute(
  'organizations/[orgId]/billing/credits/ledger',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const disabledResponse = await requireBillingApiEnabled(authResult.user);
    if (disabledResponse) {
      return disabledResponse;
    }

    const { orgId } = await params;
    try {
      const url = new URL(request.url);
      const page = await getOrgLedgerPage(
        { id: authResult.user.id },
        orgId,
        authResult.user.email,
        parseChargePageOpts(url.searchParams),
      );
      return Response.json(page);
    } catch (error) {
      return billingErrorResponse(error);
    }
  },
);
