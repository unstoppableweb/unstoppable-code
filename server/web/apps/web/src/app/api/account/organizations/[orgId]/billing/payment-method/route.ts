import { accountRoute } from '@/lib/observability/api-route';
import { removePaymentMethod } from '@/lib/billing/payment-method-service';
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

/**
 * Remove the org's default payment method. OWNER-only (mirrors the confirm
 * route's gate); ADMIN sees the card read-only in the UI and never reaches
 * here. Reuses the shared {@link removePaymentMethod} with an org owner, which
 * is idempotent, so a repeated delete still converges to "no card".
 */
export const DELETE = accountRoute(
  'organizations/[orgId]/billing/payment-method',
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
      await removePaymentMethod({ organizationId: membership.orgId });
      return Response.json({ ok: true });
    } catch (error) {
      return billingErrorResponse(error);
    }
  },
);
