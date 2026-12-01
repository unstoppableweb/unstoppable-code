import { accountRoute } from '@/lib/observability/api-route';
import { confirmPaymentMethod } from '@/lib/billing/payment-method-service';
import {
  billingErrorResponse,
  readConfirmPaymentMethodInput,
  requireBillingApiEnabled,
} from '@/lib/billing/route-support';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import { requireMembership, TeamServiceError } from '@/lib/teams/team-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Saves the confirmed card as the organization's default and nothing else.
// Shipped clients may still send the tier-era `planKey` and `subscribeNow`
// fields; they are ignored so an old build saves its card without an error.
// compat
interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const POST = accountRoute(
  'organizations/[orgId]/billing/payment-method/confirm',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const disabledResponse = await requireBillingApiEnabled(authResult.user);
    if (disabledResponse) {
      return disabledResponse;
    }

    const parsed = await parseJsonBody(request);
    if (!parsed.ok) {
      return parsed.response;
    }
    const input = readConfirmPaymentMethodInput(parsed.body);
    if (!input) {
      return jsonError(400, 'setupIntentId is required');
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
      const summary = await confirmPaymentMethod(
        { organizationId: membership.orgId },
        input,
      );
      return Response.json(summary);
    } catch (error) {
      return billingErrorResponse(error);
    }
  },
);
