// ---------------------------------------------------------------------------
// Billing admin REST — account overrides (CAN-1029).
//
// PATCH /api/admin/billing/accounts/[externalId]/overrides
// Set or clear the per-account credit price override (null clears it).
// ---------------------------------------------------------------------------

import { adminRoute } from '@/lib/observability/api-route';
import { setAccountOverrides } from '@/lib/billing/admin/account-service';
import { setAccountOverridesBodySchema } from '@/lib/billing/admin/schemas';
import {
  billingAdminErrorResponse,
  parseBillingAdminBody,
  requireBillingAdminApi,
} from '@/lib/billing/admin/route-support';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ externalId: string }>;
}

export const PATCH = adminRoute(
  'billing/accounts/[externalId]/overrides',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireBillingAdminApi(request);
    if (!auth.ok) {
      return auth.response;
    }
    const parsed = await parseBillingAdminBody(
      request,
      setAccountOverridesBodySchema,
    );
    if (!parsed.ok) {
      return parsed.response;
    }
    const { externalId } = await params;
    try {
      const account = await setAccountOverrides(
        externalId,
        parsed.data,
        auth.principal.id,
      );
      return Response.json(account);
    } catch (error) {
      return billingAdminErrorResponse(error);
    }
  },
);
