import {
  exchangeMobileOAuthCode,
  MobileOAuthServiceError,
} from '@/lib/mobile/oauth-service';
import { consumeMobileOAuthRateLimit } from '@/lib/mobile/rate-limit';
import { mobileRoute } from '@/lib/observability/api-route';

// no-store on every response: the success body carries a reusable bearer token
// that must not be retained by any cache, and error responses should not be
// cached either.
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: NO_STORE_HEADERS });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const POST = mobileRoute(
  'oauth-token',
  async (request: Request): Promise<Response> => {
    const rateLimit = consumeMobileOAuthRateLimit(request);
    if (rateLimit.limited) {
      return Response.json(
        { error: 'Too many requests' },
        {
          status: 429,
          headers: {
            ...NO_STORE_HEADERS,
            'Retry-After': String(rateLimit.retryAfterSeconds),
          },
        },
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonError(400, 'Request body must be valid JSON');
    }

    if (
      !isRecord(body) ||
      typeof body.code !== 'string' ||
      typeof body.code_verifier !== 'string'
    ) {
      return jsonError(400, 'Invalid mobile token request');
    }

    try {
      const result = await exchangeMobileOAuthCode({
        code: body.code,
        codeVerifier: body.code_verifier,
        presentedAuthorization: request.headers.get('authorization'),
      });
      return Response.json(result, { headers: NO_STORE_HEADERS });
    } catch (error) {
      if (error instanceof MobileOAuthServiceError) {
        return jsonError(error.status, error.message);
      }
      throw error;
    }
  },
);
