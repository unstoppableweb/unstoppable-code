import type { OrgAiCreditsSpendable } from '@canopy/protocol';

import { requireBrandForRoute } from '@/lib/brand';
import { billingErrorResponse } from '@/lib/billing/route-support';
import { getOrgSpendableHeadroom } from '@/lib/billing/org-spendable-service';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { isCanopyBillingEnabledForApiUser } from '@/lib/feature-flags/billing';
import { v1Route } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ brandNamespace: string; orgId: string }>;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export const GET = v1Route(
  '[brandNamespace]/organizations/[orgId]/billing/credits/spendable',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const brand = await requireBrandForRoute(request, context.params);
    if (brand instanceof Response) return brand;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const billingEnabled = await isCanopyBillingEnabledForApiUser(
      authResult.user,
    );
    if (!billingEnabled) {
      return jsonError(404, 'Not found');
    }

    const { orgId } = await context.params;
    try {
      const spendable: OrgAiCreditsSpendable = await getOrgSpendableHeadroom(
        { id: authResult.user.id },
        orgId,
      );
      return Response.json(spendable, {
        headers: { 'Cache-Control': 'private, no-store' },
      });
    } catch (error) {
      return billingErrorResponse(error);
    }
  },
);
