// ---------------------------------------------------------------------------
// Billing admin REST — credit grants (CAN-1029).
//
// POST /api/admin/billing/accounts/[externalId]/credits
// Grant (positive) or claw back (negative) AI credits for an account. Negative
// adjustments cannot overdraft the wallet (409 from the ledger).
//
// GET /api/admin/billing/accounts/[externalId]/credits
// Cursor-paged privileged ledger read (CAN-2300): the customer-safe
// `description` plus the raw `internalReason` audit field.
// ---------------------------------------------------------------------------

import { adminRoute } from '@/lib/observability/api-route';
import { getAccountCreditLedger } from '@/lib/billing/admin/credit-ledger-service';
import { grantCredits } from '@/lib/billing/admin/credit-grant-service';
import { grantCreditsBodySchema } from '@/lib/billing/admin/schemas';
import {
  billingAdminErrorResponse,
  parseBillingAdminBody,
  readOptionalAdminLimitQuery,
  requireBillingAdminApi,
} from '@/lib/billing/admin/route-support';
import { readIdempotencyKey } from '@/lib/billing/idempotency';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ externalId: string }>;
}

export const GET = adminRoute(
  'billing/accounts/[externalId]/credits',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireBillingAdminApi(request);
    if (!auth.ok) {
      return auth.response;
    }
    const { externalId } = await params;
    try {
      // CAN-2300 — `limit`/`cursor` are read here (rather than through
      // `parseChargePageOpts`) so this privileged ledger read validates `limit`
      // identically to its external counterpart: a present-but-unparseable
      // value is an input error, not a silent fall back to the default (and,
      // for a blank `?limit=`, not a silent single-row page).
      const cursor = new URL(request.url).searchParams.get('cursor');
      const opts = {
        limit: readOptionalAdminLimitQuery(request),
        cursor: cursor ?? undefined,
      };
      return Response.json(await getAccountCreditLedger(externalId, opts));
    } catch (error) {
      return billingAdminErrorResponse(error);
    }
  },
);

export const POST = adminRoute(
  'billing/accounts/[externalId]/credits',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireBillingAdminApi(request);
    if (!auth.ok) {
      return auth.response;
    }
    const parsed = await parseBillingAdminBody(request, grantCreditsBodySchema);
    if (!parsed.ok) {
      return parsed.response;
    }
    const { externalId } = await params;
    // Optional request-level idempotency (CAN-1540): dedupe only when the caller
    // supplies the header. Headers are unaffected by `parseBillingAdminBody`'s
    // `request.text()` read above.
    const idempotencyKey = readIdempotencyKey(request);
    try {
      const result = await grantCredits(
        externalId,
        parsed.data.amountCredits,
        parsed.data.reason,
        auth.principal.id,
        idempotencyKey,
      );
      // 200, not 201: this is an action endpoint that appends a signed ledger
      // adjustment for either direction (grant or clawback), not a canonical
      // resource creation — so the status is uniform across both directions.
      return Response.json(result);
    } catch (error) {
      return billingAdminErrorResponse(error);
    }
  },
);
