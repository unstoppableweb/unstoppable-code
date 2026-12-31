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

export function handleBackendApiRequest(
  request: NextRequest,
): NextResponse | null {
  const pathname = request.nextUrl.pathname;
  if (pathname !== '/api' && !pathname.startsWith('/api/')) {
    return null;
  }

  const gatewayIngress = checkBackendApiGatewayIngress(request.headers);
  const splitDeploymentEnabled =
    resolveBackendApiBase() !== LOCAL_BACKEND_API_BASE || gatewayIngress;
  const sharedHost = isSharedBackendApiRequest(
    request.headers,
    requestHost(request.headers),
  );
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
