import { v1Route } from '@/lib/observability/api-route';
import {
  CONNECT_PROVIDERS_ONBOARDING_STEP,
  markWebOnboardingCompleted,
} from '@/lib/account/onboarding-profile-service';
import { getCurrentSessionUser } from '@/lib/session-user';

export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'account/onboarding/connect-providers',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    await markWebOnboardingCompleted(
      auth.user.id,
      CONNECT_PROVIDERS_ONBOARDING_STEP,
    );
    return new Response(null, {
      status: 204,
      headers: { 'cache-control': 'private, no-store' },
    });
  },
);
