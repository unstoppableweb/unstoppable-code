import type { MobileActivationResponse } from '@canopy/protocol/mobile-promo';
import { hasMobileActivation } from '@/lib/account/device-service';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

export const GET = v1Route(
  'mobile-activation',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return Response.json(
        { error: authResult.error },
        { status: authResult.status },
      );
    }

    const response: MobileActivationResponse = {
      hasMobileActivation: await hasMobileActivation(authResult.user.id),
    };
    return Response.json(response);
  },
);
