import { accountRoute } from '@/lib/observability/api-route';
import { removePaymentMethod } from '@/lib/billing/payment-method-service';
import {
  billingErrorResponse,
  requireBillingApiEnabled,
} from '@/lib/billing/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const DELETE = accountRoute(
  'billing/payment-method',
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
      await removePaymentMethod({ userId: authResult.user.id });
      return Response.json({ ok: true });
    } catch (error) {
      return billingErrorResponse(error);
    }
  },
);
