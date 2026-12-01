import { requireBrandForRoute } from '@/lib/brand';
import { createAuthLinkCode } from '@/lib/auth-link/auth-link-service';
import { consumeAuthLinkRateLimit } from '@/lib/auth-link/rate-limit';
import { resolveAuthLinkUser } from '@/lib/auth-link/resolve-user';
import { sanitizeCallbackURL } from '@/lib/callback-url';
import { v1Route } from '@/lib/observability/api-route';
import { getRequestOrigin } from '@/lib/request-origin';

// Matches the `redirect_path` column width. `sanitizeCallbackURL` preserves the
// path's own query string (e.g. `/account/billing?plan=pro`), so the ceiling is
// generous; anything longer is rejected rather than silently truncated.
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

/**
 * Mint a single-use "magic link" the caller can open in a browser to land
 * already signed in. Authenticated by the caller's own credential — a desktop
 * `csk_` API key or a mobile/web Better Auth session bearer (see
 * `resolveAuthLinkUser`) — so a caller can only ever mint a session for its own
 * account. The long-lived credential never rides in the returned URL: only a
 * short-TTL, single-use, hashed code does.
 */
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

    // Same-origin relative path only. `sanitizeCallbackURL` preserves the path's
    // own query string and collapses anything else (absolute/protocol-relative)
    // to `/`, so the persisted value is always a safe internal destination.
    const redirectPath = sanitizeCallbackURL(body.redirectPath);

    const code = await createAuthLinkCode(resolved.userId, redirectPath);

    // Build the consume URL against the trusted request origin (NOT
    // `request.url`, which can carry a spoofed forwarded host).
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
