import { createHmac, timingSafeEqual } from 'node:crypto';
import { readAllCookieValues } from '@/lib/cookie-header';
import { getRawRequestHostFromHeaders } from '@/lib/request-origin';
import { getSigningSecrets } from '@/lib/two-factor-session';
import {
  backendApiGatewayHosts,
  configuredBackendApiCookieDomain,
  isHostUnderCookieDomain,
} from './config';

/**
 * Session-scope primitives shared by the proxy, the root layout and the
 * Better Auth cookie plugins. Kept free of auth.ts and Better Auth so the
 * proxy and layout can import it. Every value here is keyed with the Better
 * Auth signing secrets (the same source as the 2FA proof): signed with the
 * current secret, verified against any configured one, so a secret rotation
 * keeps the header and existing markers working while the old secret stays
 * listed.
 *
 * Markers bind to the raw session cookie value (not URI-decoded, see
 * `@/lib/cookie-header`), which includes Better Auth's cookie signature. If
 * Better Auth re-signs the session cookie after a rotation, the new value no
 * longer matches its marker and the user falls back to `/api` until the
 * marker is rebound: a rotation fails safe, never open.
 */

export const BACKEND_API_AUTH_SCOPE_COOKIE = 'canopy.backend_api_auth_scope';
/**
 * Max-Age of a bound scope marker: 400 days, the longest a browser keeps a
 * cookie (Chrome caps Max-Age there). It does not follow the session
 * lifetime on purpose. The marker is bound to one session token, so it is
 * inert once that token is gone, and outliving the session cookie costs
 * nothing. A session-length marker would lapse while the gateway instance,
 * which never rebinds it, keeps refreshing the parent-domain session, and the
 * interlock would then drop that browser back to `/api`.
 */
export const BOUND_SCOPE_MARKER_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;
/**
 * Plain marker value. The env-switch transition (gateway hosts unset) still
 * writes it; the session-scope interlock never accepts it.
 */
export const BACKEND_API_AUTH_SCOPE_PARENT_DOMAIN = 'parent-domain';
/**
 * Request header the proxy forwards to page renders when the visitor's
 * session reaches the parent cookie domain. Its value is a signature (see
 * {@link sessionScopeHeaderValue}), so a client-sent copy that reaches the
 * layout on a matcher-excluded path cannot forge it. The proxy also strips
 * any inbound copy.
 */
export const BACKEND_API_SESSION_SCOPE_HEADER =
  'x-canopy-backend-api-session-scope';

const SESSION_SCOPE_HEADER_LABEL =
  'canopy.backend-api-session-scope.v1:parent-domain';
const SCOPE_MARKER_LABEL = 'canopy.backend-api-scope-marker.v1:';
const BOUND_MARKER_PREFIX = `${BACKEND_API_AUTH_SCOPE_PARENT_DOMAIN}.`;
// 16 bytes (128 bits) of HMAC-SHA256, base64url without padding.
const BOUND_MARKER_MAC_BYTES = 16;
const BOUND_MARKER_PATTERN = /^parent-domain\.[A-Za-z0-9_-]{22}$/;

function mac(secret: string, data: string): Buffer {
  return createHmac('sha256', secret).update(data, 'utf8').digest();
}

function constantTimeEqual(a: string, b: string): boolean {
  const aBuffer = Buffer.from(a, 'utf8');
  const bBuffer = Buffer.from(b, 'utf8');
  return aBuffer.length === bBuffer.length && timingSafeEqual(aBuffer, bBuffer);
}

function headerValueFor(secret: string): string {
  return mac(secret, SESSION_SCOPE_HEADER_LABEL).toString('base64url');
}

function markerFor(secret: string, sessionToken: string): string {
  const digest = mac(secret, `${SCOPE_MARKER_LABEL}${sessionToken}`);
  return `${BOUND_MARKER_PREFIX}${digest
    .subarray(0, BOUND_MARKER_MAC_BYTES)
    .toString('base64url')}`;
}

/**
 * Value the proxy forwards in {@link BACKEND_API_SESSION_SCOPE_HEADER}, or
 * null when no signing secret is configured (the layout then keeps `/api`).
 */
export function sessionScopeHeaderValue(): string | null {
  const secret = getSigningSecrets()[0];
  return secret ? headerValueFor(secret) : null;
}

/** Whether a forwarded scope header was signed by this deployment. */
export function isTrustedSessionScopeHeader(value: string | null): boolean {
  if (!value) return false;
  return getSigningSecrets().some((secret) =>
    constantTimeEqual(value, headerValueFor(secret)),
  );
}

/**
 * Scope marker bound to one raw session token value:
 * `parent-domain.<base64url HMAC(secret, token)>`, truncated to 128 bits.
 * Null when no signing secret is configured.
 */
export function scopeMarkerFor(sessionToken: string): string | null {
  const secret = getSigningSecrets()[0];
  return secret ? markerFor(secret, sessionToken) : null;
}

/** Whether `value` is a marker bound to exactly this session token. */
export function scopeMarkerMatches(
  value: string | undefined,
  sessionToken: string,
): boolean {
  if (!value || !BOUND_MARKER_PATTERN.test(value)) return false;
  return getSigningSecrets().some((secret) =>
    constantTimeEqual(value, markerFor(secret, sessionToken)),
  );
}

/**
 * Whether a marker value says `parent-domain` at all: the plain legacy value
 * or a bound one, without verifying the binding. For the env-switch
 * transition and the stale-session CORS check, never for the interlock.
 */
export function isParentDomainScopeMarkerValue(
  value: string | undefined,
): boolean {
  return (
    value === BACKEND_API_AUTH_SCOPE_PARENT_DOMAIN ||
    (value !== undefined && BOUND_MARKER_PATTERN.test(value))
  );
}

/**
 * Set-Cookie for a scope marker bound to `sessionTokenValue` (the raw cookie
 * value the browser will send) at the parent domain, or null without a
 * signing secret. Long-lived: see {@link BOUND_SCOPE_MARKER_MAX_AGE_SECONDS}.
 */
function boundScopeMarkerSetCookie(
  sessionTokenValue: string,
  parentDomain: string,
  secure: boolean,
): string | null {
  const marker = scopeMarkerFor(sessionTokenValue);
  return marker
    ? [
        `${BACKEND_API_AUTH_SCOPE_COOKIE}=${marker}`,
        `Max-Age=${BOUND_SCOPE_MARKER_MAX_AGE_SECONDS}`,
        `Domain=${parentDomain}`,
        'Path=/',
        'HttpOnly',
        ...(secure ? ['Secure'] : []),
        'SameSite=Lax',
      ].join('; ')
    : null;
}

/**
 * The parent cookie domain when a moved session could be on this request,
 * from cheap checks only (no HMAC): the Cookie header Better Auth reads
 * (`ctx.headers`, as better-call's `parseCookies` does) carries a scope
 * marker, gateway hosts are configured (without them the proxy's env-switch
 * transition owns cookie scopes) and the request host is under the parent
 * domain, as the proxy requires before moving a session.
 */
export function movedSessionCandidateDomain(
  headers: Headers | undefined,
): string | undefined {
  if (!headers?.get('cookie')?.includes(`${BACKEND_API_AUTH_SCOPE_COOKIE}=`)) {
    return undefined;
  }
  const parentDomain = configuredBackendApiCookieDomain();
  if (
    !parentDomain ||
    !isHostUnderCookieDomain(
      getRawRequestHostFromHeaders({ headers }),
      parentDomain,
    ) ||
    backendApiGatewayHosts().length === 0
  ) {
    return undefined;
  }
  return parentDomain;
}

/**
 * Whether the session Better Auth reads for this request (the first copy of
 * the session token, as better-call's `parseCookies` keeps) is one the proxy
 * moved: a scope marker copy is bound to it. Another brand host's own older
 * host-only session, sent ahead of a moved parent-domain copy, is not
 * mirrored, so it cannot overwrite the moved session at the parent domain.
 */
function readSessionWasMoved(
  cookieHeader: string | null,
  sessionTokenName: string,
): boolean {
  const [token] = readAllCookieValues(cookieHeader, sessionTokenName);
  return (
    token !== undefined &&
    readAllCookieValues(cookieHeader, BACKEND_API_AUTH_SCOPE_COOKIE).some(
      (marker) => scopeMarkerMatches(marker, token),
    )
  );
}

interface ParsedSetCookie {
  name: string;
  value: string;
  domain: string | undefined;
  path: string | undefined;
  maxAge: string | undefined;
  secure: boolean;
}

function parseSetCookie(setCookie: string): ParsedSetCookie {
  const [nameValue, ...attributes] = setCookie.split(';');
  const separator = nameValue.indexOf('=');
  const parsed: ParsedSetCookie = {
    name: separator > 0 ? nameValue.slice(0, separator).trim() : '',
    value: separator > 0 ? nameValue.slice(separator + 1).trim() : '',
    domain: undefined,
    path: undefined,
    maxAge: undefined,
    secure: false,
  };
  for (const attribute of attributes) {
    const index = attribute.indexOf('=');
    const key = (index === -1 ? attribute : attribute.slice(0, index))
      .trim()
      .toLowerCase();
    const value = index === -1 ? '' : attribute.slice(index + 1).trim();
    if (key === 'domain') parsed.domain = value;
    else if (key === 'path') parsed.path = value;
    else if (key === 'max-age') parsed.maxAge = value;
    else if (key === 'secure') parsed.secure = true;
  }
  return parsed;
}

function serializeExpiry(
  name: string,
  options: { domain?: string; path?: string; secure: boolean },
): string {
  return [
    `${name}=`,
    'Max-Age=0',
    ...(options.domain ? [`Domain=${options.domain}`] : []),
    `Path=${options.path ?? '/'}`,
    'HttpOnly',
    ...(options.secure ? ['Secure'] : []),
    'SameSite=Lax',
  ].join('; ');
}

/**
 * Marker Set-Cookie values that follow a mirrored session token: re-bound to
 * a newly set token at the parent domain, or expired in both scopes with it.
 */
function markerSetCookies(
  sessionCookie: ParsedSetCookie,
  parentDomain: string,
): string[] {
  if (sessionCookie.value === '' || Number(sessionCookie.maxAge) <= 0) {
    return [undefined, parentDomain].map((domain) =>
      serializeExpiry(BACKEND_API_AUTH_SCOPE_COOKIE, {
        domain,
        secure: sessionCookie.secure,
      }),
    );
  }
  const marker = boundScopeMarkerSetCookie(
    sessionCookie.value,
    parentDomain,
    sessionCookie.secure,
  );
  return marker ? [marker] : [];
}

/** Better Auth's session cookie names (`ctx.authCookies`). */
export interface SessionCookieNames {
  sessionToken: string;
  sessionData: string;
  dontRememberToken: string;
}

/**
 * Parent-domain Set-Cookie values that keep a moved session in step with the
 * host-only session cookies a brand-host response writes. Shared by
 * `brandSessionScopeMirrorPlugin` and routes that mint sessions outside
 * Better Auth's endpoint pipeline, so both write the same cookies. Empty
 * unless the request presents a moved session ({@link readSessionWasMoved})
 * on a host under the parent domain ({@link movedSessionCandidateDomain}).
 *
 * - `session_token` and `dont_remember` values, sets and expiries, are
 *   copied to `Domain=<parent>`. The marker is re-bound to a newly set token
 *   or expired in both scopes with it.
 * - Writes of `session_data` and its `.N` chunks expire the parent copy
 *   instead of copying it.
 * - Names `setCookies` already writes at a domain are left alone.
 *
 * The marker HMAC runs only when the response writes a cookie to mirror.
 */
export function movedSessionMirrorSetCookies(
  requestHeaders: Headers | undefined,
  setCookies: readonly string[],
  names: SessionCookieNames,
): string[] {
  const parentDomain = movedSessionCandidateDomain(requestHeaders);
  if (!parentDomain) return [];
  const isSessionData = (name: string): boolean =>
    name === names.sessionData ||
    (name.startsWith(`${names.sessionData}.`) &&
      /^\d+$/.test(name.slice(names.sessionData.length + 1)));
  const parsed = setCookies.map(parseSetCookie);
  const scopedNames = new Set(
    parsed.filter((cookie) => cookie.domain !== undefined).map((c) => c.name),
  );
  const mirrorable = parsed
    .map((cookie, index) => ({ cookie, setCookie: setCookies[index] }))
    .filter(
      ({ cookie }) =>
        cookie.domain === undefined &&
        !scopedNames.has(cookie.name) &&
        (cookie.name === names.sessionToken ||
          cookie.name === names.dontRememberToken ||
          isSessionData(cookie.name)),
    );
  if (
    mirrorable.length === 0 ||
    !readSessionWasMoved(
      requestHeaders?.get('cookie') ?? null,
      names.sessionToken,
    )
  ) {
    return [];
  }
  const expiredSessionData = new Set<string>();
  return mirrorable.flatMap(({ cookie, setCookie }) => {
    if (isSessionData(cookie.name)) {
      if (expiredSessionData.has(cookie.name)) return [];
      expiredSessionData.add(cookie.name);
      return [
        serializeExpiry(cookie.name, {
          domain: parentDomain,
          path: cookie.path,
          secure: cookie.secure,
        }),
      ];
    }
    return [
      `${setCookie}; Domain=${parentDomain}`,
      ...(cookie.name === names.sessionToken
        ? markerSetCookies(cookie, parentDomain)
        : []),
    ];
  });
}
