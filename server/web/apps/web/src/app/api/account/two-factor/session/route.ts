import { accountRoute } from '@/lib/observability/api-route';
import {
  TWO_FACTOR_INVALID_CODE_ERROR,
  type TwoFactorSessionRequest,
  type TwoFactorSessionPurpose,
  type TwoFactorSessionResponse,
} from '@/lib/account-api-contracts';
import { completeTwoFactorSession } from '@/lib/account/two-factor-session-service';
import type { RateLimitedTwoFactorSession } from '@/lib/account/two-factor-session-service';
import {
  buildExpiredTwoFactorProofCookies,
  getSessionTokenFromRequest,
} from '@/lib/two-factor-session';

async function readBody(
  request: Request,
): Promise<TwoFactorSessionRequest | null> {
  try {
    const body: unknown = await request.json();
    if (typeof body !== 'object' || body === null || !('code' in body)) {
      return null;
    }

    if (typeof body.code !== 'string') {
      return null;
    }

    const purpose = readPurpose(body);

    return {
      code: body.code,
      trustDevice: 'trustDevice' in body && body.trustDevice === true,
      ...(purpose ? { purpose } : {}),
    };
  } catch {
    return null;
  }
}

function readPurpose(
  body: object & Record<'code', unknown>,
): TwoFactorSessionPurpose | null {
  if (!('purpose' in body)) {
    return null;
  }

  return body.purpose === 'login' || body.purpose === 'setup'
    ? body.purpose
    : null;
}

function isRateLimitedResult(
  result: Exclude<Awaited<ReturnType<typeof completeTwoFactorSession>>, null>,
): result is RateLimitedTwoFactorSession {
  return 'status' in result && result.status === 'rate-limited';
}

export const POST = accountRoute(
  'two-factor/session',
  async (request: Request): Promise<Response> => {
    const body = await readBody(request);

    if (!body) {
      return Response.json(
        { error: TWO_FACTOR_INVALID_CODE_ERROR },
        { status: 401 },
      );
    }

    const result = await completeTwoFactorSession({
      body,
      headers: request.headers,
      fallbackSessionToken: getSessionTokenFromRequest(request),
    });

    if (!result) {
      return Response.json(
        { error: TWO_FACTOR_INVALID_CODE_ERROR },
        { status: 401 },
      );
    }

    if (isRateLimitedResult(result)) {
      return Response.json(
        { message: 'Too many requests. Please try again later.' },
        {
          status: 429,
          statusText: 'Too Many Requests',
          headers: {
            'X-Retry-After': String(result.retryAfterSeconds),
          },
        },
      );
    }

    const response = Response.json({
      ok: true,
    } satisfies TwoFactorSessionResponse);

    for (const setCookie of result.setCookies) {
      response.headers.append('Set-Cookie', setCookie);
    }

    for (const setCookie of result.completionCookies) {
      response.headers.append('Set-Cookie', setCookie);
    }

    return response;
  },
);

export const DELETE = accountRoute(
  'two-factor/session',
  async (): Promise<Response> => {
    const response = new Response(null, { status: 204 });
    for (const setCookie of buildExpiredTwoFactorProofCookies()) {
      response.headers.append('Set-Cookie', setCookie);
    }
    return response;
  },
);
