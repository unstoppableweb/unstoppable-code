import { accountRoute } from '@/lib/observability/api-route';
import {
  getOrgChargeHistory,
  parseChargePageOpts,
} from '@/lib/billing/charge-history-service';
import { requireBillingApiEnabled } from '@/lib/billing/route-support';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const GET = accountRoute(
  'organizations/[orgId]/billing/history',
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
      const page = await getOrgChargeHistory(
        { id: authResult.user.id },
        orgId,
        parseChargePageOpts(url.searchParams),
      );
      return Response.json(page);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
