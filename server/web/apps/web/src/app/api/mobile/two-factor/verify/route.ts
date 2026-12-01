import {
  MobileOAuthServiceError,
  verifyMobileTwoFactor,
} from '@/lib/mobile/oauth-service';
import { consumeMobileOAuthRateLimit } from '@/lib/mobile/rate-limit';
import { mobileRoute } from '@/lib/observability/api-route';

// no-store on every response: the success body carries a single-use exchange
// code, and error responses should not be cached either.
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

function jsonError(
  status: number,
  error: string,
  headers: HeadersInit = {},
): Response {
  return Response.json(
    {
      error,
    },
    {
      status,
      headers: { ...NO_STORE_HEADERS, ...headers },
    },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const POST = mobileRoute(
  'two-factor/verify',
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
      typeof body.challenge !== 'string' ||
      typeof body.code !== 'string' ||
      typeof body.code_verifier !== 'string'
    ) {
      return jsonError(400, 'Invalid mobile two-factor request');
    }

    try {
      const result = await verifyMobileTwoFactor({
        challenge: body.challenge,
        code: body.code,
        codeVerifier: body.code_verifier,
        userAgent: request.headers.get('user-agent') ?? undefined,
      });
      return Response.json(result, { headers: NO_STORE_HEADERS });
    } catch (error) {
      if (error instanceof MobileOAuthServiceError) {
        return jsonError(
          error.status,
          error.message,
          error.retryAfterSeconds
            ? { 'Retry-After': String(error.retryAfterSeconds) }
            : {},
        );
      }
      throw error;
    }
  },
);
