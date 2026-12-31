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
    const idempotencyKey = readIdempotencyKey(request);
    try {
      const result = await grantCredits(
        externalId,
        parsed.data.amountCredits,
        parsed.data.reason,
        auth.principal.id,
        idempotencyKey,
      );
      return Response.json(result);
    } catch (error) {
      return billingAdminErrorResponse(error);
    }
  },
);
