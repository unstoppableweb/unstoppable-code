import { accountRoute } from '@/lib/observability/api-route';
import { confirmPaymentMethod } from '@/lib/billing/payment-method-service';
import {
  billingErrorResponse,
  readConfirmPaymentMethodInput,
  requireBillingApiEnabled,
} from '@/lib/billing/route-support';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Saves the confirmed card as the user's default and nothing else. Shipped
// clients may still send the tier-era `planKey` and `subscribeNow` fields; they
// are ignored so an old build saves its card without an error. // compat
export const POST = accountRoute(
  'billing/payment-method/confirm',
  async (request: Request): Promise<Response> => {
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

    try {
      const summary = await confirmPaymentMethod(
        { userId: authResult.user.id },
        input,
      );
      return Response.json(summary);
    } catch (error) {
      return billingErrorResponse(error);
    }
  },
);
