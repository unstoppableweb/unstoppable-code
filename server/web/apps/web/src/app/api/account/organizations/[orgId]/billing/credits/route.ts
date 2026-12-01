import { accountRoute } from '@/lib/observability/api-route';
import { getOrgCreditsSummary } from '@/lib/billing/credits-summary-service';
import {
  billingErrorResponse,
  requireBillingApiEnabled,
} from '@/lib/billing/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const GET = accountRoute(
  'organizations/[orgId]/billing/credits',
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
      const summary = await getOrgCreditsSummary(
        { id: authResult.user.id },
        orgId,
      );
      return Response.json(summary, {
        headers: { 'Cache-Control': 'private, no-store' },
      });
    } catch (error) {
      return billingErrorResponse(error);
    }
  },
);
