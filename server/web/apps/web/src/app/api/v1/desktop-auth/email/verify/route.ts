import { verifyDesktopEmail } from '@/lib/desktop-auth/email-service';
import { v1Route } from '@/lib/observability/api-route';
import { desktopStepResponse } from '../../_lib';

export const POST = v1Route(
  'desktop-auth/email/verify',
  async (request: Request): Promise<Response> => {
    const result = await verifyDesktopEmail(request);
    return desktopStepResponse(
      result.body,
      result.status,
      result.retryAfterSeconds,
    );
  },
);
