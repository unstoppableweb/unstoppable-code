import { accountRoute } from '@/lib/observability/api-route';
import { getOrgBillingSummary } from '@/lib/billing/billing-summary-service';
import { requireBillingApiEnabled } from '@/lib/billing/route-support';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const GET = accountRoute(
  'organizations/[orgId]/billing',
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
      const summary = await getOrgBillingSummary(
        { id: authResult.user.id },
        orgId,
      );
      return Response.json(summary);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
