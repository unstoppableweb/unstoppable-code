import { resolveMobileOAuthComplete } from '@/lib/mobile/oauth-service';
import { mobileRoute } from '@/lib/observability/api-route';

// Thin transport adapter. The mobile OAuth completion and token-handoff
// workflow, including the two-factor gate, lives in the service module.
export const GET = mobileRoute(
  'oauth-complete',
  async (request: Request): Promise<Response> => {
    return resolveMobileOAuthComplete(request);
  },
);
