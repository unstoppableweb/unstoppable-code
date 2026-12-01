import { resolveMobileOAuthError } from '@/lib/mobile/oauth-service';
import { mobileRoute } from '@/lib/observability/api-route';

// Thin transport adapter. Better Auth redirects here (the flow's
// errorCallbackURL) on provider error/cancellation; the service translates it
// into the mobile app deep link.
export const GET = mobileRoute(
  'oauth-error',
  async (request: Request): Promise<Response> => {
    return resolveMobileOAuthError(request);
  },
);
