import {
  DesktopTwoFactorError,
  verifyDesktopTwoFactor,
} from '@/lib/desktop-auth/two-factor-service';
import { isJsonContentType } from '@/lib/desktop-auth/bounded-json';
import { consumeDesktopAuthRateLimit } from '@/lib/desktop-auth/rate-limit';
import { v1Route } from '@/lib/observability/api-route';
import { desktopStepResponse, readJsonObject } from '../_lib';

// The desktop submits a second factor for its own challenge (CAN-10018).
export const POST = v1Route(
  'desktop-auth/two-factor',
  async (request: Request): Promise<Response> => {
    // Before the budget, so a refused cross-site request doesn't spend it.
    if (!isJsonContentType(request)) {
      return desktopStepResponse({ error: 'failed' }, 400);
    }
    const limited = consumeDesktopAuthRateLimit(request);
    if (limited.limited) {
      return desktopStepResponse(
        { error: 'rate_limited', retryAfterSeconds: limited.retryAfterSeconds },
        429,
        limited.retryAfterSeconds,
      );
    }
    const body = await readJsonObject(request);
    if (!body) return desktopStepResponse({ error: 'failed' }, 400);
    try {
      const { code } = await verifyDesktopTwoFactor({
        challenge: body.challenge,
        code: body.code,
        codeVerifier: body.codeVerifier,
        userAgent: request.headers.get('user-agent'),
      });
      return desktopStepResponse({ result: 'code', code });
    } catch (error) {
      if (error instanceof DesktopTwoFactorError) {
        return desktopStepResponse(
          {
            error: error.code,
            ...(error.retryAfterSeconds === undefined
              ? {}
              : { retryAfterSeconds: error.retryAfterSeconds }),
          },
          error.status,
          error.retryAfterSeconds,
        );
      }
      throw error;
    }
  },
);
