import { resolveMobileOAuthComplete } from '@/lib/mobile/oauth-service';
import { mobileRoute } from '@/lib/observability/api-route';

export const GET = mobileRoute(
  'oauth-complete',
  async (request: Request): Promise<Response> => {
    return resolveMobileOAuthComplete(request);
  },
);
