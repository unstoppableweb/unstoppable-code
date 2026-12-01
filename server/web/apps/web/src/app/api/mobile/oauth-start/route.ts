import { resolveMobileOAuthStart } from '@/lib/mobile/oauth-service';
import { mobileRoute } from '@/lib/observability/api-route';

// Thin transport adapter. The mobile OAuth start workflow lives in the service
// module.
export const GET = mobileRoute(
  'oauth-start',
  async (request: Request): Promise<Response> => {
    return resolveMobileOAuthStart(request);
  },
);
