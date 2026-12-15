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

/** Session cookies in the family Better Auth writes here. */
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

/**
 * Set-Cookie values that re-issue the session token, `dont_remember` and the
 * scope marker at `domain` and expire their host-only copies. The lifetime
 * restarts at the full session lifetime, or session-only with `dont_remember`.
 * Unlike the token, `dont_remember` needs no raw round-trip check: nothing
 * binds to its raw value.
 */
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

/**
 * Move an existing Better Auth session between host-only and parent-domain
 * scope on the first page response after a rollout flag change. Better Auth
 * can only expire the scope it is currently configured to write, so leaving
 * the old scope behind would make enablement 401 and rollback/sign-out appear
 * to resurrect a still-valid session.
 *
 * Skipped entirely once `BACKEND_API_GATEWAY_HOSTS` is configured. Both scopes
 * are then legitimate at once: the gateway instance writes parent-domain
 * cookies that brand pages also receive, and both instances read either scope
 * because they share cookie names and the secret. A transition here would move
 * or expire the gateway session from a brand page. Sign-out expires both
 * scopes itself (`signOutCookieScopesPlugin`), so leaving them is safe. The
 * one-way {@link planBrandSessionMove} covers that mode instead.
 */
function transitionBackendAuthSessionCookie(
  request: NextRequest,
  response: NextResponse,
  publicOrigin: URL,
): NextResponse {
  const { sessionCookie, dontRememberCookie } = authSessionCookies(request);
  const configuredDomain = configuredBackendApiCookieDomain();
  if (!sessionCookie || !configuredDomain) return response;
  // After the cheap bail-outs: with no valid prefix this never runs, so a bad
  // BACKEND_API_GATEWAY_HOSTS cannot fail page responses (auth.ts fails at
  // load when a valid prefix is configured).
  if (backendApiGatewayHosts().length > 0) return response;

  const activeDomain = backendApiCookieDomain();
  // Either parent-domain form counts: this transition writes the plain
  // marker, the brand-session move a bound one.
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

/**
 * Distinct values the browser sent for the session token cookie, read only in
 * the cookie family Better Auth writes here, so a cookie planted under the
 * other family's name cannot shadow the real session.
 */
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

/** Whether any scope marker copy is bound to this exact session token. */
function hasBoundScopeMarker(
  request: NextRequest,
  sessionToken: string,
): boolean {
  return readAllCookieValues(
    request.headers.get('cookie'),
    AUTH_COOKIE_SCOPE_MARKER,
  ).some((value) => scopeMarkerMatches(value, sessionToken));
}

/**
 * Parent domain to move this brand-host session to once the rollout flag is
 * confirmed on, or null. See "Session move to the parent domain" in
 * docs/web-secrets-and-config.md.
 */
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
    // After the prefix check, as in transitionBackendAuthSessionCookie.
    backendApiGatewayHosts().length === 0 ||
    isBackendApiGatewayIngress(request.headers) ||
    !isHostUnderCookieDomain(getRawRequestHostFromHeaders(request), domain) ||
    // Already moved (the steady state): bail before the work below.
    hasBoundScopeMarker(request, token) ||
    // The marker binds the raw token value, so the re-issued cookie must
    // carry exactly the value the browser sent.
    serializedAuthCookie(sessionCookie.name, sessionCookie.value, {
      secure: false,
    })?.split(';', 1)[0] !== `${sessionCookie.name}=${token}` ||
    // A session that can never move (no signing secret) stays synchronous.
    !scopeMarkerFor(token)
  ) {
    return null;
  }
  return domain;
}

/**
 * Whether the page may be told the visitor's session reaches the parent
 * domain: no session at all (nor a pending 2FA sign-in), or exactly one
 * distinct session token value with at least one scope marker copy bound to
 * it. The plain `parent-domain` marker never counts, nor does a marker bound
 * to another token, so a marker tossed in from a sibling subdomain, or left
 * over from an ended session, keeps the page on `/api`. So does a host-only
 * session, or two different token values (one per scope), unless this
 * response just `moved` it.
 */
function sessionReadableAtParentDomain(
  request: NextRequest,
  moved: boolean,
): boolean {
  if (moved) return true;
  const sessions = sessionTokenValues(request);
  if (sessions.length === 0) {
    // Either family: a pending sign-in only ever withholds the prefix.
    return !(
      request.cookies.has(BETTER_AUTH_COOKIES.twoFactor) ||
      request.cookies.has(BETTER_AUTH_COOKIES.twoFactorSecure)
    );
  }
  return sessions.length === 1 && hasBoundScopeMarker(request, sessions[0]);
}

/**
 * The signed scope header to forward to this page render, or null. Skipped
 * when the layout would not read it: the env switch already decides the base,
 * or no prefix the browser could be moved to exists.
 */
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

/**
 * The Set-Cookie values of a one-way move of this host-only session to
 * `domain`, or null when it cannot move as sent. `session_data` (and `.N`
 * chunks) is expired in both scopes. 2FA proofs move as
 * `buildMovedTwoFactorProofCookies` decides.
 */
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

/** Applies a planned move. Private, never stored: a cache would replay it. */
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

/**
 * Path PREFIXES exempt from every branch below — the auth bounce AND the
 * storefront fallback.
 *
 * Exported so `__tests__/proxy.test.ts` can assert every entry is also in the
 * generated owned-route set. That turns a hand-maintained duplicate into a
 * checked invariant — and it matters more since CAN-2232, because a path that
 * escapes BOTH this guard and the owned set no longer 404s, it 301s off-site.
 */
export const ASSET_PREFIX_GUARDS: readonly string[] = [
  // A 301 or /login bounce on a build asset white-screens the app.
  '/_next/',
  // JSON APIs: a 301 drops POST bodies and breaks CORS preflight.
  '/api/',
  '/.well-known/',
  // Brand assets must never be bounced to /login.
  '/brand/',
  // App store / Play Store badges on the public /download page (see
  // PUBLIC_EXACT_PATHS in `lib/routes/public-routes.ts`) — anonymous visitors
  // with no session cookie must still see them, not a /login bounce for every
  // <img> request.
  '/store-badges/',
  // Marketing assets under apps/web/public/landing/ (the homepage hero's
  // pattern masks and the app-window mock's editor icon). The homepage is in
  // PUBLIC_EXACT_PATHS, so anonymous visitors must be able to fetch these too,
  // and `/_next/image` re-enters this proxy cookie-less for a same-origin src
  // (see '/mobile-app-hero.png' below) — a /login bounce here breaks the icon
  // for signed-in visitors as well.
  '/landing/',
  // PDF.js worker, fonts, cmaps and wasm (`scripts/web/copy-pdf-worker.mjs`).
  // A public shared PDF artifact loads them for signed-out viewers too; a
  // /login bounce hands PDF.js an HTML page and the PDF never renders. Every
  // file here is public, so keep the directory to that script's static output.
  '/pdf-worker/',
];

/** Exact paths exempt from every branch below. See {@link ASSET_PREFIX_GUARDS}. */
export const ASSET_EXACT_GUARDS: readonly string[] = [
  '/favicon.ico',
  '/icon.png',
  // The bare `/api` path. The split-deployment matcher above no longer excludes
  // `api(?:/|$)`, and the `'/api/'` prefix guard does not cover the slashless
  // form — without this entry a `GET /api` falls through to the page-navigation
  // branches and 307s to /login (plus attribution cookies and view analytics)
  // instead of 404ing as it did before the matcher widened.
  '/api',
  // Crawlers fetch /robots.txt with no session cookie. Bouncing it to /login
  // would leave every crawler with no policy at all — the exact "no crawl
  // directive anywhere" gap that got shared AI conversations indexed
  // elsewhere. Must stay above the auth redirect.
  '/robots.txt',
  // Same contract as /robots.txt directly above, and required for it to mean
  // anything: robots.txt advertises `Sitemap: <origin>/sitemap.xml`, and a
  // crawler follows that URL with no session cookie. Without this guard the
  // sitemap 307s to /login, so every marketing URL it exists to publish stays
  // undiscovered while robots.txt claims otherwise. Must stay above the auth
  // redirect (and above the attribution branch, so a `?utm_*` crawl of the
  // sitemap returns XML rather than the HTML capture interstitial).
  '/sitemap.xml',
  // Exact text catalog: bypass auth, storefront fallback and attribution.
  '/llms.txt',
  // The branded OpenGraph/Twitter share image is referenced by absolute URL in
  // page metadata and fetched anonymously by social/link-preview crawlers
  // (Slack, Twitter, Facebook, validators). It must never be bounced to /login
  // or share previews break for signed-out viewers.
  '/opengraph-image',
  // Marketing hero on /products/mobile-app, served from apps/web/public.
  // Routing it through `/_next/image` is NOT sufficient on its own: the
  // optimizer resolves a same-origin src via `fetchInternalImage`, which builds
  // its mock request with no headers at all — so the internal fetch re-enters
  // this proxy with no session cookie and 307s to /login for EVERY visitor,
  // signed in or not. Same contract as /store-badges/* below.
  '/mobile-app-hero.png',
  // CAN-5982 Linux installer, fetched anonymously by
  // `curl -fsSL https://unstoppable.ai/install.sh | sh`. A 307 to /login would
  // hand `sh` an HTML page.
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

function createPageCsp(request: NextRequest): PageCsp | null {
  const mode = readCspMode();
  const header = cspHeaderName(mode);
  if (!header) return null;

  const nonce = createCspNonce();
  // Violation reports include the document URL and referrer. Keep query strings
  // and path-embedded bearer capabilities out of direct violation reports.
  const reportable =
    !request.nextUrl.search &&
    !hasSensitiveCspReferrer(request) &&
    redactCapabilityPathname(request.nextUrl.pathname) ===
      request.nextUrl.pathname;
  const contribution = csp.contribution({ reportable });
  const { reportUri } = contribution;
  const brand = resolveBrandFromHost(request.headers.get('host'));
  return {
    header,
    nonce,
    value: buildContentSecurityPolicy({
      nonce,
      isDev: process.env.NODE_ENV === 'development',
      mode,
      // Admitted whenever the browser could be moved there, independent of
      // the LaunchDarkly rollout flag the layout reads.
      backendApiOrigin: switchableBackendApiBase(),
      marketingFormUrl: brand?.web.marketing?.chatUrl,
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
  // Sanitize before every branch, including backend API/CORS and asset paths.
  const cleanHeaders = attribution.sanitizeRequestHeaders(incoming.headers);
  cleanHeaders.delete(BACKEND_API_SESSION_SCOPE_HEADER);
  // Downstream limiters (Better Auth included) key on this; never the client's.
  cleanHeaders.delete(CLIENT_IP_HEADER);
  const clientIp = resolveProxyClientIp(incoming);
  if (clientIp) cleanHeaders.set(CLIENT_IP_HEADER, clientIp);
  const request = new NextRequest(incoming, { headers: cleanHeaders });
  const { pathname, search } = request.nextUrl;
  // This must precede ASSET_PREFIX_GUARDS: `/api/` remains guarded from every
  // page-navigation branch below, while enabled split deployments still need
  // middleware to answer preflight and attach CORS headers.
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
  const render = (moveDomain: string | null): NextResponse =>
    applyPageCsp(
      handlePageRequest(request, requestedPath, csp, moveDomain),
      csp,
    );
  const moveDomain = sessionMoveDomain(request);
  if (!moveDomain) return render(null);
  // The only asynchronous path: the flag is read live, bounded, and fails
  // to no move.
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

  // Resolve redirects against the public origin (x-forwarded-host), not
  // request.url — the packaged standalone server binds to 0.0.0.0:3000 and
  // request.url would leak that unreachable internal authority. The host is
  // validated against the known brand allowlist, so a spoofed forwarded host
  // cannot turn these auth redirects into an off-origin open redirect.
  const origin = getRequestOriginFromHeaders(request);
  // The move's outcome, not the intent, decides both the response cookies
  // and whether the page is told the session reaches the parent domain.
  const move = moveDomain
    ? planBrandSessionMove(request, moveDomain, origin)
    : null;
  const sessionScopeHeader = sessionScopeHeaderFor(request, move !== null);

  // Apex storefront fallback (CAN-2232). Position is load-bearing in both
  // directions:
  //
  // * AFTER the asset guard above. A 301 on `/_next/*` is catastrophic and
  //   browser-cached: RSC fetches turn soft navigations into hard navigations
  //   off-site, and JS chunks come back as `text/html` 404s from the
  //   storefront, white-screening the app.
  // * BEFORE the anonymous `/login` bounce below. That bounce is the entire
  //   problem: SEO and bookmark traffic is anonymous, so without this it 307s
  //   to a sign-in page instead of reaching the storefront.
  // * NOT nested inside `!sessionCookie`. Ownership is a property of the path,
  //   not the session — a signed-in Canopy user clicking an old storefront
  //   bookmark must still reach the storefront.
  //
  // Arming is keyed on the RAW forwarded host, NOT `origin.host`. This is
  // load-bearing and counter-intuitive: `getRequestOriginFromHeaders` maps an
  // *untrusted* host onto the canonical `BETTER_AUTH_URL` origin, and in prod
  // that origin is itself one of the armed hosts — so passing `origin.host`
  // here would make an unknown or spoofed `x-forwarded-host` ARM the fallback
  // rather than leave it inert, and every internal scanner or synthetic hitting
  // a non-`/api` path on an unrecognized host would 301 off-site. Comparing the
  // raw header against the closed allowlist fails closed instead. (This is not
  // an open-redirect vector either way — the destination origin is structurally
  // fixed in the deployment's storefront resolver — but "a host no brand
  // claims never arms" only holds with the raw host.)
  const storefrontRedirect = storefront.redirectResponse({
    pathname,
    search,
    method: request.method,
    requestHost: getRawRequestHostFromHeaders(request) ?? '',
    env: process.env,
  });
  if (storefrontRedirect) return storefrontRedirect;

  // Move public marketing before attribution capture so the final root page
  // receives the original campaign query exactly once. Auth/API/assets and
  // storefront ownership retain their existing branches and origins.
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
  // The deployment's campaign capture (CAN-7961). It owns only initial
  // GET/HEAD navigations carrying a tracked campaign.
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
    // Unreachable with a move today (never RSC), but a page told the session
    // moved must also receive the move.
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
    // Depends on the visitor's session, so never shareable. This also outranks
    // a matching `headers()` rule, such as the public image cache rule that
    // Next applies case-insensitively to paths like `/Landing/x.png`.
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
  // `api/v1/storage/transfers` (CAN-7960) is excluded because the proxy buffers
  // request bodies and passes on only `proxyClientMaxBodySize` bytes, below a
  // 25 MiB feedback zip; the relay streams the body itself. Without the proxy
  // the route has no trusted client IP (the proxy is what strips a client-sent
  // `x-canopy-client-ip`), so it and its wrapper must never read that header
  // or a limiter keyed on it: `makeInstrumentedRoute` reads only the method.
  // Its signed token is its only gate. The public object route
  // (`api/v1/storage/public/**`) stays behind the proxy.
  matcher: [
    '/((?!\\.well-known(?:/|$)|_next/static(?:/|$)|_next/image(?:/|$)|favicon\\.ico$|icon\\.png$|opengraph-image$|brand/|store-badges/|api/v1/storage/transfers(?:/|$)).*)',
  ],
};
