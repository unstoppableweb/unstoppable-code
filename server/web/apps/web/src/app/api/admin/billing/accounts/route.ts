// ---------------------------------------------------------------------------
// Billing admin REST — account lookup (CAN-1029).
//
// GET /api/admin/billing/accounts?query=<email|externalId>
// Resolves the billing account (plan, subscriptions, overrides, payment method,
// wallet balance) for the owning user/organization.
// ---------------------------------------------------------------------------

import { adminRoute } from '@/lib/observability/api-route';
import { lookupAccount } from '@/lib/billing/admin/account-service';
import {
  billingAdminErrorResponse,
  requireBillingAdminApi,
} from '@/lib/billing/admin/route-support';
import { jsonError } from '@/lib/session-user';

export const dynamic = 'force-dynamic';

export const GET = adminRoute(
  'billing/accounts',
  async (request: Request): Promise<Response> => {
    const auth = await requireBillingAdminApi(request);
    if (!auth.ok) {
      return auth.response;
    }
    const query = new URL(request.url).searchParams.get('query')?.trim();
    if (!query) {
      return jsonError(400, 'query is required');
    }
    try {
      return Response.json(await lookupAccount(query));
    } catch (error) {
      return billingAdminErrorResponse(error);
    }
  },
);
