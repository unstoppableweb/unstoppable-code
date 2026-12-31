import { resolveMobileOAuthError } from '@/lib/mobile/oauth-service';
import { mobileRoute } from '@/lib/observability/api-route';

export const GET = mobileRoute(
  'oauth-error',
  async (request: Request): Promise<Response> => {
    return resolveMobileOAuthError(request);
  },
);
