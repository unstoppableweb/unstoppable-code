import { requireBrandForRoute } from '@/lib/brand';
import { createAuthLinkCode } from '@/lib/auth-link/auth-link-service';
import { consumeAuthLinkRateLimit } from '@/lib/auth-link/rate-limit';
import { resolveAuthLinkUser } from '@/lib/auth-link/resolve-user';
import { sanitizeCallbackURL } from '@/lib/callback-url';
import { v1Route } from '@/lib/observability/api-route';
import { getRequestOrigin } from '@/lib/request-origin';

const MAX_REDIRECT_PATH_LENGTH = 2048;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonError(status: 400 | 401 | 403 | 429, error: string): Response {
  return Response.json(
    { error },
    { status, headers: { 'Cache-Control': 'no-store' } },
  );
}

export const POST = v1Route(
  '[brandNamespace]/auth-link',
  async (
    request: Request,
    context: { params: Promise<{ brandNamespace: string }> },
  ): Promise<Response> => {
    const brand = await requireBrandForRoute(request, context.params);
    if (brand instanceof Response) return brand;

    const rateLimit = consumeAuthLinkRateLimit(request, 'mint');
    if (rateLimit.limited) {
      return Response.json(
        { error: 'Too many requests' },
        {
          status: 429,
          headers: {
            'Retry-After': String(rateLimit.retryAfterSeconds),
            'Cache-Control': 'no-store',
          },
        },
      );
    }

    const resolved = await resolveAuthLinkUser(request);
    if (!resolved.ok) {
      return jsonError(resolved.status, resolved.error);
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonError(400, 'Request body must be valid JSON');
    }
    if (!isRecord(body) || typeof body.redirectPath !== 'string') {
      return jsonError(400, 'redirectPath is required');
    }
    if (body.redirectPath.length > MAX_REDIRECT_PATH_LENGTH) {
      return jsonError(400, 'redirectPath is too long');
    }

    const redirectPath = sanitizeCallbackURL(body.redirectPath);

    const code = await createAuthLinkCode(resolved.userId, redirectPath);

    const origin = await getRequestOrigin();
    const url = new URL(
      `/api/v1/${brand.web.apiNamespace}/auth-link/consume`,
      origin,
    );
    url.searchParams.set('code', code);

    return Response.json(
      { url: url.toString() },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  },
);
