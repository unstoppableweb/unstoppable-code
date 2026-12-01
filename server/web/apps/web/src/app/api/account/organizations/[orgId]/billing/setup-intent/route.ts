import { accountRoute } from '@/lib/observability/api-route';
import { createSetupIntent } from '@/lib/billing/payment-method-service';
import {
  billingErrorResponse,
  requireBillingApiEnabled,
} from '@/lib/billing/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';
import { requireMembership, TeamServiceError } from '@/lib/teams/team-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const POST = accountRoute(
  'organizations/[orgId]/billing/setup-intent',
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
      const membership = await requireMembership(authResult.user.id, orgId);
      if (membership.role !== 'OWNER') {
        throw new TeamServiceError(
          403,
          'Only organization owners can manage billing',
        );
      }
      const result = await createSetupIntent(
        {
          organizationId: membership.orgId,
        },
        crypto.randomUUID(),
      );
      return Response.json(result);
    } catch (error) {
      return billingErrorResponse(error);
    }
  },
);
