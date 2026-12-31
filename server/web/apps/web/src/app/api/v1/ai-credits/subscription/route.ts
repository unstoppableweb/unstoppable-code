import type { AiCreditsSubscription } from '@canopy/protocol';
import { v1Route } from '@/lib/observability/api-route';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { LEGACY_PLAN } from '@/lib/billing/legacy-wire-constants';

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

    const subscription: AiCreditsSubscription = {
      email: authResult.user.email,
      active: false,
      plan: LEGACY_PLAN ?? undefined,
      source: 'canopy',
    };
    return Response.json(subscription);
  },
);
