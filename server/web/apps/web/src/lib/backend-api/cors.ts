import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { BETTER_AUTH_COOKIES } from '@/lib/account-api-contracts';
import { OWNER_DEPARTURE_ACCOUNT_HEADER } from '@/lib/shared-containers/owner-departure-account';
import { readAllCookieValues } from '@/lib/cookie-header';
import {
  allowedClientOrigins,
  LOCAL_BACKEND_API_BASE,
  resolveBackendApiBase,
} from './config';
import { checkBackendApiGatewayIngress } from './gateway-ingress';
import { CLOUD_TURN_DELIVERY_ATTEMPT_HEADER } from './request-headers';
import {
  BACKEND_API_AUTH_SCOPE_COOKIE,
  isParentDomainScopeMarkerValue,
} from './session-scope';
import { isSharedBackendApiRequest, requestHost } from './shared-host';

export const BACKEND_API_CORS_ALLOW_METHODS =
  'GET,PUT,PATCH,POST,DELETE,OPTIONS';

// Keep this list synchronized with every custom header sent by browser backend
// calls. Browsers reject the preflight before a route handler can explain a
// missing entry, so additions belong here and in the exact-list proxy test.
export const BACKEND_API_CORS_ALLOW_HEADERS = `Accept,Authorization,Content-Type,X-API-Key,X-Canopy-Client,X-Canopy-Client-Version,X-Canopy-Device-Id,${OWNER_DEPARTURE_ACCOUNT_HEADER},X-Canopy-Wake,X-Cloud-Bound-Session-Id,X-Cloud-Turn-Request-Id,${CLOUD_TURN_DELIVERY_ATTEMPT_HEADER},X-Portal-Asset-Acknowledgement,X-Two-Factor-Verified,X-Agent-Conversation-Capabilities`;

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function appendVaryOrigin(headers: Headers): void {
  const existing = headers.get('Vary');
  const values = existing
    ? existing
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
    : [];
  if (!values.some((value) => value.toLowerCase() === 'origin')) {
    values.push('Origin');
  }
  headers.set('Vary', values.join(', '));
}

function addCorsHeaders(response: NextResponse, origin: string | null): void {
  appendVaryOrigin(response.headers);
  if (!origin || !allowedClientOrigins().includes(origin)) return;

  response.headers.set('Access-Control-Allow-Origin', origin);
  response.headers.set('Access-Control-Allow-Credentials', 'true');
  response.headers.set(
    'Access-Control-Allow-Methods',
    BACKEND_API_CORS_ALLOW_METHODS,
  );
  response.headers.set(
    'Access-Control-Allow-Headers',
    BACKEND_API_CORS_ALLOW_HEADERS,
  );
  response.headers.set(
    'Access-Control-Expose-Headers',
    `set-auth-token,Retry-After,${OWNER_DEPARTURE_ACCOUNT_HEADER}`,
  );
}

/**
 * The shared backend API host (gateway ingress or the env-switched backend
 * host, see `isSharedBackendApiRequest`) serves every brand under one Host:
 * `lib/brand.ts` resolves the brand from the requesting page's Origin (or
 * Referer), so a cached response for one brand could be served to another.
 * Every such `/api` response, errors and 404s included, is therefore
 * `private, no-store, no-transform`. The proxy sets it on the pass-through
 * response, and Next applies middleware response headers before the route
 * runs, so it overrides a route handler's own Cache-Control (`sendResponse`
 * only adds headers that are absent). Next also copies proxy response headers
 * onto the request (resolve-routes), which is harmless here.
 *
 * `no-transform` matters for SSE: those routes send `no-cache, no-transform`,
 * this value replaces theirs, and Next's compression skips gzip only when
 * `no-transform` is present. Without it gateway event streams would be
 * gzip-encoded and intermediaries free to transform them.
 *
 * Brand-host responses keep their own policy: their Host names the brand.
 */
export const BACKEND_API_SHARED_HOST_CACHE_CONTROL =
  'private, no-store, no-transform';

function applySharedHostCachePolicy(
  response: NextResponse,
  sharedHost: boolean,
): NextResponse {
  if (sharedHost) {
    response.headers.set(
      'Cache-Control',
      BACKEND_API_SHARED_HOST_CACHE_CONTROL,
    );
  }
  return response;
}

function hasSessionCookie(request: NextRequest): boolean {
  return Boolean(
    request.cookies.get(BETTER_AUTH_COOKIES.sessionToken) ||
    request.cookies.get(BETTER_AUTH_COOKIES.sessionTokenSecure),
  );
}

/**
 * Handles only split-deployment API concerns. Returning a response here keeps
 * API traffic out of page redirects, attribution, auth bounces, and analytics.
 */
export function handleBackendApiRequest(
  request: NextRequest,
): NextResponse | null {
  const pathname = request.nextUrl.pathname;
  if (pathname !== '/api' && !pathname.startsWith('/api/')) {
    return null;
  }

  // Gateway ingress needs cross-origin handling whatever the switch says: the
  // rollout flag can point brand pages at the gateway at runtime. A bad gateway
  // host list falls back to brand ingress, as the client-IP check does, so it
  // cannot fail every API request.
  const gatewayIngress = checkBackendApiGatewayIngress(request.headers);
  const splitDeploymentEnabled =
    resolveBackendApiBase() !== LOCAL_BACKEND_API_BASE || gatewayIngress;
  // Same predicate brand resolution uses, so the cache policy covers exactly
  // the requests whose brand comes from Origin/Referer.
  const sharedHost = isSharedBackendApiRequest(
    request.headers,
    requestHost(request.headers),
  );
  // Plain (env-switch transition) or bound (session move) marker alike.
  const hasStaleParentDomainSession = readAllCookieValues(
    request.headers.get('cookie'),
    BACKEND_API_AUTH_SCOPE_COOKIE,
  ).some(isParentDomainScopeMarkerValue);
  if (!splitDeploymentEnabled && !hasStaleParentDomainSession) return null;

  const origin = request.headers.get('Origin');
  const originAllowed =
    origin !== null && allowedClientOrigins().includes(origin);

  if (!splitDeploymentEnabled) {
    if (
      UNSAFE_METHODS.has(request.method) &&
      origin !== null &&
      hasSessionCookie(request) &&
      !originAllowed
    ) {
      return new NextResponse('Forbidden', { status: 403 });
    }
    return null;
  }

  if (request.method === 'OPTIONS') {
    const response = new NextResponse(null, { status: 204 });
    addCorsHeaders(response, origin);
    if (originAllowed) response.headers.set('Access-Control-Max-Age', '600');
    return applySharedHostCachePolicy(response, sharedHost);
  }

  if (
    UNSAFE_METHODS.has(request.method) &&
    origin !== null &&
    hasSessionCookie(request) &&
    !originAllowed
  ) {
    const response = new NextResponse('Forbidden', { status: 403 });
    addCorsHeaders(response, origin);
    return applySharedHostCachePolicy(response, sharedHost);
  }

  const response = NextResponse.next();
  addCorsHeaders(response, origin);
  return applySharedHostCachePolicy(response, sharedHost);
}
