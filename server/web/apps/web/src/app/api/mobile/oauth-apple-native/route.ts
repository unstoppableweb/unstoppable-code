import { resolveMobileAppleNative } from '@/lib/mobile/oauth-service';
import { mobileRoute } from '@/lib/observability/api-route';

export const POST = mobileRoute(
  'oauth-apple-native',
  async (request: Request): Promise<Response> => {
    return resolveMobileAppleNative(request);
  },
);
