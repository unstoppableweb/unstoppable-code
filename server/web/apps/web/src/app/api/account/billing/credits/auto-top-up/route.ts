import { accountRoute } from '@/lib/observability/api-route';
import {
  updateAutoTopUpSettings,
  type AutoTopUpSettingsInput,
} from '@/lib/billing/auto-top-up-service';
import { BillingServiceError } from '@/lib/billing/billing-errors';
import {
  billingErrorResponse,
  readAutoTopUpSettingsInput,
  requireBillingApiEnabled,
} from '@/lib/billing/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const PUT = accountRoute(
  'billing/credits/auto-top-up',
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
    const input: AutoTopUpSettingsInput | null = readAutoTopUpSettingsInput(
      parsed.body,
    );
    if (!input) {
      return billingErrorResponse(
        new BillingServiceError(400, 'enabled must be a boolean'),
      );
    }

    try {
      const result = await updateAutoTopUpSettings(
        { userId: authResult.user.id },
        input,
      );
      return Response.json(result);
    } catch (error) {
      return billingErrorResponse(error);
    }
  },
);
