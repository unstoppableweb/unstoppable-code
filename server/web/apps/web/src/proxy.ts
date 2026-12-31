import { NextResponse } from 'next/server';
import { NextRequest } from 'next/server';
import { BETTER_AUTH_COOKIES } from '@/lib/account-api-contracts';
import {
  getRawRequestHostFromHeaders,
  getRequestOriginFromHeaders,
} from '@/lib/request-origin';
import {
  createDesktopAuthCallbackCookie,
  DESKTOP_AUTH_CALLBACK_COOKIE_MAX_AGE_SECONDS,
  restoreNextNormalizedDesktopAuthCallback,
} from '@/lib/desktop-auth-stash';
import {
  classifyProxyRoute,
  hasProxySession,
  isPageDocumentRequest,
} from '@/lib/routes/proxy-route-policy';
import { resolveRootMarketingRedirect } from '@/lib/marketing-domain';
import { siteCanonicalOrigin } from '@/lib/seo/site-origin';
import {
  ARTICLE_IMAGE_CACHE_CONTROL,
  isArticleImageRequest,
} from '@/lib/public-image-cache-headers';

import { handleBackendApiRequest } from '@/lib/backend-api/cors';
import {
  BACKEND_API_AUTH_SCOPE_COOKIE,
  BACKEND_API_AUTH_SCOPE_PARENT_DOMAIN,
  BACKEND_API_SESSION_SCOPE_HEADER,
  BOUND_SCOPE_MARKER_MAX_AGE_SECONDS,
  isParentDomainScopeMarkerValue,
  scopeMarkerFor,
  scopeMarkerMatches,
  sessionScopeHeaderValue,
} from '@/lib/backend-api/session-scope';
import {
  backendApiCookieDomain,
  backendApiGatewayHosts,
  configuredBackendApiCookieDomain,
  isBackendApiGatewayIngress,
  isHostUnderCookieDomain,
  LOCAL_BACKEND_API_BASE,
  resolveBackendApiBase,
  switchableBackendApiBase,
} from '@/lib/backend-api/config';
import { agentPrefixFlagWithinBound } from '@/lib/backend-api/browser-base';
import {
  activeBetterAuthCookieNames,
  BETTER_AUTH_SESSION_EXPIRES_IN_SECONDS,
} from '@/lib/better-auth-cookie-names';
import { CLIENT_IP_HEADER } from '@/lib/client-ip';
import { readAllCookieValues } from '@/lib/cookie-header';
import { resolveProxyClientIp } from '@/lib/proxy-client-ip';
import { buildMovedTwoFactorProofCookies } from '@/lib/two-factor-session';
import { attribution, csp, storefront } from '@/hosted/registry.proxy';
import { resolveBrandFromHost } from '@/lib/brand';
import { redactCapabilityPathname } from '@/lib/sensitive-url';
import { liveArtifactShareDomain } from '@/lib/shared-artifacts/live-share-domain';
import {
  liveArtifactHandoffFormAction,
  sharedArtifactSharePath,
} from '@canopy/protocol/shared-artifacts';
import {
  buildContentSecurityPolicy,
  createCspNonce,
  cspHeaderName,
  readCspMode,
  reportingEndpointsHeaderValue,
} from '@/lib/security/content-security-policy';

const AUTH_COOKIE_SCOPE_MARKER = BACKEND_API_AUTH_SCOPE_COOKIE;
const AUTH_COOKIE_SCOPE_HOST = 'host';
const AUTH_COOKIE_SCOPE_PARENT_DOMAIN = BACKEND_API_AUTH_SCOPE_PARENT_DOMAIN;

function serializedAuthCookie(
  name: string,
  value: string,
  options: {
    domain?: string;
    expires?: Date;
    maxAge?: number;
    secure: boolean;
  },
): string | null {
  const response = NextResponse.next();
  response.cookies.set(name, value, {
    domain: options.domain,
    expires: options.expires,
    httpOnly: true,
    maxAge: options.maxAge,
    path: '/',
    sameSite: 'lax',
    secure: options.secure,
  });
  return response.headers.get('set-cookie');
}

function appendAuthCookie(
  response: NextResponse,
  name: string,
  value: string,
  options: {
    domain?: string;
    expires?: Date;
    maxAge?: number;
    secure: boolean;
  },
): void {
  const serialized = serializedAuthCookie(name, value, options);
  if (serialized) response.headers.append('set-cookie', serialized);
}

type RequestCookieValue = ReturnType<NextRequest['cookies']['get']>;

function authSessionCookies(request: NextRequest): {
  sessionCookie: RequestCookieValue;
  dontRememberCookie: RequestCookieValue;
} {
  const names = activeBetterAuthCookieNames();
  return {
    sessionCookie: request.cookies.get(names.sessionToken),
    dontRememberCookie: request.cookies.get(names.dontRemember),
  };
}

function authCookieSecure(
  publicOrigin: URL,
  sessionCookieName: string,
): boolean {
  return (
    publicOrigin.protocol === 'https:' ||
    sessionCookieName.startsWith('__Secure-')
  );
}

function authCookie(
  ...args: Parameters<typeof serializedAuthCookie>
): string[] {
  return [serializedAuthCookie(...args) ?? []].flat();
}

function parentDomainAuthCookies(
  request: NextRequest,
  domain: string,
  secure: boolean,
  markerValue: string,
  markerMaxAge?: number,
): string[] {
  const { sessionCookie, dontRememberCookie } = authSessionCookies(request);
  if (!sessionCookie) return [];
  const expired = { expires: new Date(0), maxAge: 0, secure };
  const liveCookie = {
    ...(dontRememberCookie
      ? {}
      : { maxAge: BETTER_AUTH_SESSION_EXPIRES_IN_SECONDS }),
    domain,
    secure,
  };
  return [
    ...authCookie(sessionCookie.name, '', expired),
    ...authCookie(sessionCookie.name, sessionCookie.value, liveCookie),
    ...(dontRememberCookie
      ? [
          ...authCookie(dontRememberCookie.name, '', expired),
          ...authCookie(dontRememberCookie.name, dontRememberCookie.value, {
            domain,
            secure,
          }),
        ]
      : []),
    ...authCookie(AUTH_COOKIE_SCOPE_MARKER, '', expired),
    ...authCookie(
      AUTH_COOKIE_SCOPE_MARKER,
      markerValue,
      markerMaxAge === undefined
        ? liveCookie
        : { domain, maxAge: markerMaxAge, secure },
    ),
  ];
}

function transitionBackendAuthSessionCookie(
  request: NextRequest,
  response: NextResponse,
  publicOrigin: URL,
): NextResponse {
  const { sessionCookie, dontRememberCookie } = authSessionCookies(request);
  const configuredDomain = configuredBackendApiCookieDomain();
  if (!sessionCookie || !configuredDomain) return response;
  if (backendApiGatewayHosts().length > 0) return response;

  const activeDomain = backendApiCookieDomain();
  const marker = request.cookies.get(AUTH_COOKIE_SCOPE_MARKER)?.value;
  if (
    activeDomain
      ? isParentDomainScopeMarkerValue(marker)
      : marker === AUTH_COOKIE_SCOPE_HOST
  ) {
    return response;
  }

  const secure = authCookieSecure(publicOrigin, sessionCookie.name);
  const expired = {
    expires: new Date(0),
    maxAge: 0,
    secure,
  };
  const liveCookie = {
    ...(dontRememberCookie
      ? {}
      : { maxAge: BETTER_AUTH_SESSION_EXPIRES_IN_SECONDS }),
    secure,
  };

  if (activeDomain) {
    for (const setCookie of parentDomainAuthCookies(
      request,
      activeDomain,
      secure,
      AUTH_COOKIE_SCOPE_PARENT_DOMAIN,
    )) {
      response.headers.append('set-cookie', setCookie);
    }
  } else {
    appendAuthCookie(response, sessionCookie.name, sessionCookie.value, {
      ...liveCookie,
    });
    appendAuthCookie(response, sessionCookie.name, '', {
      ...expired,
      domain: configuredDomain,
    });
    if (dontRememberCookie) {
      appendAuthCookie(
        response,
        dontRememberCookie.name,
        dontRememberCookie.value,
        { secure },
      );
      appendAuthCookie(response, dontRememberCookie.name, '', {
        ...expired,
        domain: configuredDomain,
      });
    }
    appendAuthCookie(
      response,
      AUTH_COOKIE_SCOPE_MARKER,
      AUTH_COOKIE_SCOPE_HOST,
      {
        ...liveCookie,
      },
    );
    appendAuthCookie(response, AUTH_COOKIE_SCOPE_MARKER, '', {
      ...expired,
      domain: configuredDomain,
    });
  }

  return response;
}

function sessionTokenValues(request: NextRequest): string[] {
  return [
    ...new Set(
      readAllCookieValues(
        request.headers.get('cookie'),
        activeBetterAuthCookieNames().sessionToken,
      ),
    ),
  ];
}

function hasBoundScopeMarker(
  request: NextRequest,
  sessionToken: string,
): boolean {
  return readAllCookieValues(
    request.headers.get('cookie'),
    AUTH_COOKIE_SCOPE_MARKER,
  ).some((value) => scopeMarkerMatches(value, sessionToken));
}

function sessionMoveDomain(request: NextRequest): string | null {
  const domain = configuredBackendApiCookieDomain();
  const [token, ...others] = sessionTokenValues(request);
  const { sessionCookie } = authSessionCookies(request);
  if (
    !domain ||
    !token ||
    others.length > 0 ||
    !sessionCookie ||
    resolveBackendApiBase() !== LOCAL_BACKEND_API_BASE ||
    !isPageDocumentRequest(
      request.method,
      request.nextUrl.pathname,
      request.headers,
    ) ||
    backendApiGatewayHosts().length === 0 ||
    isBackendApiGatewayIngress(request.headers) ||
    !isHostUnderCookieDomain(getRawRequestHostFromHeaders(request), domain) ||
    hasBoundScopeMarker(request, token) ||
    serializedAuthCookie(sessionCookie.name, sessionCookie.value, {
      secure: false,
    })?.split(';', 1)[0] !== `${sessionCookie.name}=${token}` ||
    !scopeMarkerFor(token)
  ) {
    return null;
  }
  return domain;
}

function sessionReadableAtParentDomain(
  request: NextRequest,
  moved: boolean,
): boolean {
  if (moved) return true;
  const sessions = sessionTokenValues(request);
  if (sessions.length === 0) {
    return !(
      request.cookies.has(BETTER_AUTH_COOKIES.twoFactor) ||
      request.cookies.has(BETTER_AUTH_COOKIES.twoFactorSecure)
    );
  }
  return sessions.length === 1 && hasBoundScopeMarker(request, sessions[0]);
}

function sessionScopeHeaderFor(
  request: NextRequest,
  moved: boolean,
): string | null {
  if (
    resolveBackendApiBase() !== LOCAL_BACKEND_API_BASE ||
    !switchableBackendApiBase() ||
    !sessionReadableAtParentDomain(request, moved)
  ) {
    return null;
  }
  return sessionScopeHeaderValue();
}

function planBrandSessionMove(
  request: NextRequest,
  domain: string,
  publicOrigin: URL,
): string[] | null {
  const [token] = sessionTokenValues(request);
  const { sessionCookie } = authSessionCookies(request);
  const marker = token ? scopeMarkerFor(token) : null;
  if (!sessionCookie || !marker) return null;
  const secure = authCookieSecure(publicOrigin, sessionCookie.name);
  const sessionData = activeBetterAuthCookieNames().sessionData;
  const sessionDataNames = new Set([sessionData]);
  for (const { name } of request.cookies.getAll()) {
    if (
      name.startsWith(`${sessionData}.`) &&
      /^\d+$/.test(name.slice(sessionData.length + 1))
    ) {
      sessionDataNames.add(name);
    }
  }
  return [
    ...parentDomainAuthCookies(
      request,
      domain,
      secure,
      marker,
      BOUND_SCOPE_MARKER_MAX_AGE_SECONDS,
    ),
    ...[...sessionDataNames].flatMap((name) =>
      [undefined, domain].flatMap((scope) =>
        authCookie(name, '', {
          domain: scope,
          expires: new Date(0),
          maxAge: 0,
          secure,
        }),
      ),
    ),
    ...buildMovedTwoFactorProofCookies(request.headers, domain, token),
  ];
}

function applyBrandSessionMove(
  response: NextResponse,
  move: string[],
): NextResponse {
  for (const setCookie of move) {
    response.headers.append('set-cookie', setCookie);
  }
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

function rememberDesktopAuthContinuation(
  callbackURL: string,
  response: NextResponse,
  publicOrigin: URL,
): NextResponse {
  if (
    callbackURL !== '/desktop-auth' &&
    !callbackURL.startsWith('/desktop-auth?')
  ) {
    return response;
  }
  const cookie = createDesktopAuthCallbackCookie(callbackURL);
  if (!cookie) return response;

  response.cookies.set(cookie.name, cookie.value, {
    httpOnly: true,
    maxAge: DESKTOP_AUTH_CALLBACK_COOKIE_MAX_AGE_SECONDS,
    path: '/desktop-auth',
    sameSite: 'lax',
    secure: publicOrigin.protocol === 'https:',
  });
  return response;
}

export const ASSET_PREFIX_GUARDS: readonly string[] = [
  '/_next/',
  '/api/',
  '/.well-known/',
  '/brand/',
  '/store-badges/',
  '/landing/',
  '/pdf-worker/',
];

export const ASSET_EXACT_GUARDS: readonly string[] = [
  '/favicon.ico',
  '/icon.png',
  '/api',
  '/robots.txt',
  '/sitemap.xml',
  '/llms.txt',
  '/opengraph-image',
  '/mobile-app-hero.png',
  '/install.sh',
];

interface PageCsp {
  header: string;
  nonce: string;
  reportingEndpoints?: string;
  value: string;
}

function hasSensitiveCspReferrer(request: NextRequest): boolean {
  const referrer = request.headers.get('referer');
  if (!referrer) return false;

  try {
    const url = new URL(referrer);
    return Boolean(
      url.search || redactCapabilityPathname(url.pathname) !== url.pathname,
    );
  } catch {
    return false;
  }
}

const SHARE_PAGE_PREFIX = sharedArtifactSharePath('');

function createPageCsp(request: NextRequest): PageCsp | null {
  const mode = readCspMode();
  const header = cspHeaderName(mode);
  if (!header) return null;

  const nonce = createCspNonce();
  const reportable =
    !request.nextUrl.search &&
    !hasSensitiveCspReferrer(request) &&
    redactCapabilityPathname(request.nextUrl.pathname) ===
      request.nextUrl.pathname;
  const contribution = csp.contribution({ reportable });
  const { reportUri } = contribution;
  const brand = resolveBrandFromHost(request.headers.get('host'));
  const shareDomain = request.nextUrl.pathname.startsWith(SHARE_PAGE_PREFIX)
    ? liveArtifactShareDomain()
    : null;
  return {
    header,
    nonce,
    value: buildContentSecurityPolicy({
      nonce,
      isDev: process.env.NODE_ENV === 'development',
      mode,
      backendApiOrigin: switchableBackendApiBase(),
      marketingFormUrl: brand?.web.marketing?.chatUrl,
      ...(shareDomain === null
        ? {}
        : {
            liveArtifactFormAction: liveArtifactHandoffFormAction(shareDomain),
          }),
      contribution,
    }),
    reportingEndpoints: reportUri
      ? reportingEndpointsHeaderValue(reportUri)
      : undefined,
  };
}

function forwardedPageRequestHeaders(
  request: NextRequest,
  requestedPath: string,
  csp: PageCsp | null,
  sessionScopeHeader: string | null,
): Headers {
  const headers = attribution.sanitizeRequestHeaders(request.headers);
  headers.delete('x-nonce');
  headers.delete('content-security-policy');
  headers.delete('content-security-policy-report-only');
  if (sessionScopeHeader) {
    headers.set(BACKEND_API_SESSION_SCOPE_HEADER, sessionScopeHeader);
  }
  headers.set('x-canopy-pathname', requestedPath);
  if (csp) {
    headers.set('x-nonce', csp.nonce);
    headers.set(csp.header, csp.value);
  }
  return headers;
}

function applyPageCsp(
  response: NextResponse,
  csp: PageCsp | null,
): NextResponse {
  if (!csp) return response;
  response.headers.set(csp.header, csp.value);
  if (csp.reportingEndpoints) {
    response.headers.set('Reporting-Endpoints', csp.reportingEndpoints);
  }
  return response;
}

export function proxy(
  incoming: NextRequest,
): NextResponse | Promise<NextResponse> {
  const cleanHeaders = attribution.sanitizeRequestHeaders(incoming.headers);
  cleanHeaders.delete(BACKEND_API_SESSION_SCOPE_HEADER);
  cleanHeaders.delete(CLIENT_IP_HEADER);
  const clientIp = resolveProxyClientIp(incoming);
  if (clientIp) cleanHeaders.set(CLIENT_IP_HEADER, clientIp);
  const request = new NextRequest(incoming, { headers: cleanHeaders });
  const { pathname, search } = request.nextUrl;
  const backendApiResponse = handleBackendApiRequest(request);
  if (backendApiResponse) {
    if (backendApiResponse.headers.get('x-middleware-next') === '1') {
      const forwarded = NextResponse.next({
        request: { headers: cleanHeaders },
      });
      for (const [name, value] of forwarded.headers)
        backendApiResponse.headers.set(name, value);
    }
    return backendApiResponse;
  }

  const requestedPath =
    pathname === '/desktop-auth'
      ? restoreNextNormalizedDesktopAuthCallback(`${pathname}${search}`)
      : `${pathname}${search}`;

  if (
    ASSET_PREFIX_GUARDS.some((prefix) => pathname.startsWith(prefix)) ||
    ASSET_EXACT_GUARDS.includes(pathname)
  ) {
    return NextResponse.next({ request: { headers: cleanHeaders } });
  }

  const csp = createPageCsp(request);
  if (isArticleImageRequest(request.method, pathname)) {
    const headers = forwardedPageRequestHeaders(
      request,
      requestedPath,
      csp,
      sessionScopeHeaderFor(request, false),
    );
    const response = NextResponse.next({ request: { headers } });
    response.headers.set('Cache-Control', ARTICLE_IMAGE_CACHE_CONTROL);
    return applyPageCsp(response, csp);
  }
  const render = (moveDomain: string | null): NextResponse =>
    applyPageCsp(
      handlePageRequest(request, requestedPath, csp, moveDomain),
      csp,
    );
  const moveDomain = sessionMoveDomain(request);
  if (!moveDomain) return render(null);
  return agentPrefixFlagWithinBound({ warn: true }).then((enabled) =>
    render(enabled ? moveDomain : null),
  );
}

function handlePageRequest(
  request: NextRequest,
  requestedPath: string,
  csp: PageCsp | null,
  moveDomain: string | null,
): NextResponse {
  const { pathname, search } = request.nextUrl;

  const origin = getRequestOriginFromHeaders(request);
  const move = moveDomain
    ? planBrandSessionMove(request, moveDomain, origin)
    : null;
  const sessionScopeHeader = sessionScopeHeaderFor(request, move !== null);

  const storefrontRedirect = storefront.redirectResponse({
    pathname,
    search,
    method: request.method,
    requestHost: getRawRequestHostFromHeaders(request) ?? '',
    env: process.env,
  });
  if (storefrontRedirect) return storefrontRedirect;

  const rawRequestHost = getRawRequestHostFromHeaders(request);
  const marketingRedirect = resolveRootMarketingRedirect({
    requestHost: rawRequestHost,
    pathname,
    search,
    method: request.method,
    canonicalOrigin: siteCanonicalOrigin(),
    brand: resolveBrandFromHost(rawRequestHost),
    signInMode: process.env.CANOPY_WEB_SIGN_IN_MODE,
  });
  if (marketingRedirect) {
    const response = NextResponse.redirect(marketingRedirect, 308);
    response.headers.set('Cache-Control', 'public, max-age=300');
    return response;
  }

  const temporaryTwoFactor = Boolean(
    request.cookies.get(BETTER_AUTH_COOKIES.twoFactor) ||
    request.cookies.get(BETTER_AUTH_COOKIES.twoFactorSecure),
  );
  const route = classifyProxyRoute(
    pathname,
    hasProxySession(request.cookies),
    temporaryTwoFactor,
  );
  const capture = attribution.begin({
    request,
    requestedPath,
    origin,
    route,
    cspNonce: csp?.nonce,
  });
  if (capture.kind === 'pass-through') {
    const headers = forwardedPageRequestHeaders(
      request,
      requestedPath,
      csp,
      sessionScopeHeader,
    );
    const response = NextResponse.next({ request: { headers } });
    return move ? applyBrandSessionMove(response, move) : response;
  }
  if (capture.kind === 'respond') return capture.response;
  const finishCapture = capture.finish;

  function finishResponse(response: NextResponse): NextResponse {
    const transitioned = transitionBackendAuthSessionCookie(
      request,
      finishCapture(response),
      origin,
    );
    return move ? applyBrandSessionMove(transitioned, move) : transitioned;
  }

  if (!route.willPassAuth) {
    const loginUrl = new URL('/login', origin);
    loginUrl.searchParams.set('callbackURL', requestedPath);
    const bounce = NextResponse.redirect(loginUrl);
    bounce.headers.set('Cache-Control', 'no-store');
    return finishResponse(
      rememberDesktopAuthContinuation(requestedPath, bounce, origin),
    );
  }

  const headers = forwardedPageRequestHeaders(
    request,
    requestedPath,
    csp,
    sessionScopeHeader,
  );
  capture.forward(headers);
  return finishResponse(
    rememberDesktopAuthContinuation(
      requestedPath,
      NextResponse.next({
        request: {
          headers,
        },
      }),
      origin,
    ),
  );
}

export const config = {
  matcher: [
    '/((?!\\.well-known(?:/|$)|_next/static(?:/|$)|_next/image(?:/|$)|favicon\\.ico$|icon\\.png$|opengraph-image$|brand/|store-badges/|api/v1/storage/transfers(?:/|$)).*)',
  ],
};
