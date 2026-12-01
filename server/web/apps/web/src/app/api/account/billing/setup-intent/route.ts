import { accountRoute } from '@/lib/observability/api-route';
import { createSetupIntent } from '@/lib/billing/payment-method-service';
import {
  billingErrorResponse,
  requireBillingApiEnabled,
} from '@/lib/billing/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = accountRoute(
  'billing/setup-intent',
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
      const result = await createSetupIntent(
        { userId: authResult.user.id },
        crypto.randomUUID(),
      );
      return Response.json(result);
    } catch (error) {
      return billingErrorResponse(error);
    }
  },
);
