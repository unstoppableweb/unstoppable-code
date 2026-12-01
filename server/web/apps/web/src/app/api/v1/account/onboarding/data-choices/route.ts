import { v1Route } from '@/lib/observability/api-route';
import {
  DATA_CHOICES_ONBOARDING_STEP,
  markWebOnboardingCompleted,
} from '@/lib/account/onboarding-profile-service';
import { getCurrentSessionUser } from '@/lib/session-user';

export const dynamic = 'force-dynamic';

/**
 * The signed-in "What you share" sheet was saved: it doesn't show again for
 * this account. The choices are stored in the browser's cookie-consent
 * cookie; this records only that the step is done. Idempotent. Browser
 * sessions only; the session lookup refuses a guest.
 */
export const POST = v1Route(
  'account/onboarding/data-choices',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    await markWebOnboardingCompleted(
      auth.user.id,
      DATA_CHOICES_ONBOARDING_STEP,
    );
    return new Response(null, {
      status: 204,
      headers: { 'cache-control': 'private, no-store' },
    });
  },
);
