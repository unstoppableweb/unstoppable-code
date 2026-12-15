import { requestDesktopPasswordReset } from '@/lib/desktop-auth/email-service';
import { v1Route } from '@/lib/observability/api-route';
import { desktopStepResponse } from '../../_lib';

// In-app desktop email step (CAN-10018). Thin adapter over the service.
export const POST = v1Route(
  'desktop-auth/email/request-reset',
  async (request: Request): Promise<Response> => {
    const result = await requestDesktopPasswordReset(request);
    return desktopStepResponse(
      result.body,
      result.status,
      result.retryAfterSeconds,
    );
  },
);
