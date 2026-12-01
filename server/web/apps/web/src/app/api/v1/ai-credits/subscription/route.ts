import type { AiCreditsSubscription } from '@canopy/protocol';
import { v1Route } from '@/lib/observability/api-route';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { getUserBillingSummary } from '@/lib/billing/billing-summary-service';

export const dynamic = 'force-dynamic';

export const GET = v1Route(
  'ai-credits/subscription',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return Response.json(
        { error: authResult.error },
        { status: authResult.status },
      );
    }

    // A subscription-only projection: it reads the billing summary and never
    // the balance, which desktops request in parallel.
    const summary = await getUserBillingSummary({
      id: authResult.user.id,
      externalId: authResult.user.externalId,
    });
    const subscription: AiCreditsSubscription = {
      email: authResult.user.email,
      active: summary.status === 'ACTIVE' || summary.status === 'TRIALING',
      plan: summary.plan?.displayName,
      status: summary.status ? summary.status.toLowerCase() : undefined,
      renewsAt: summary.nextBillingDate ?? undefined,
      source: 'canopy',
    };
    return Response.json(subscription);
  },
);
