import { resolveMobileAppleNative } from '@/lib/mobile/oauth-service';
import { mobileRoute } from '@/lib/observability/api-route';

// Thin transport adapter. The Apple native id-token sign-in workflow —
// rate limiting, Better Auth verification, the two-factor gate, and the PKCE
// exchange-code/challenge minting — lives in the service module.
export const POST = mobileRoute(
  'oauth-apple-native',
  async (request: Request): Promise<Response> => {
    return resolveMobileAppleNative(request);
  },
);
