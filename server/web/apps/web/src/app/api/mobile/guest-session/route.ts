import {
  resolveMobileGuestAvailability,
  resolveMobileGuestSessionMint,
} from '@/lib/mobile/guest-session-service';
import { mobileRoute } from '@/lib/observability/api-route';

// Thin transport adapter. The guest gates and the mint live in the service
// module.
export const GET = mobileRoute(
  'guest-session',
  async (): Promise<Response> => resolveMobileGuestAvailability(),
);

export const POST = mobileRoute(
  'guest-session',
  async (request: Request): Promise<Response> =>
    resolveMobileGuestSessionMint(request),
);
