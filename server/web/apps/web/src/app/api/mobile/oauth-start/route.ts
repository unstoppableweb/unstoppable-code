import { resolveMobileOAuthStart } from '@/lib/mobile/oauth-service';
import { mobileRoute } from '@/lib/observability/api-route';

export const GET = mobileRoute(
  'oauth-start',
  async (request: Request): Promise<Response> => {
    return resolveMobileOAuthStart(request);
  },
);
