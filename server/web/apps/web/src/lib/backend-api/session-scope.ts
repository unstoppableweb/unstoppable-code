import { createHmac, timingSafeEqual } from 'node:crypto';
import { readAllCookieValues } from '@/lib/cookie-header';
import { getRawRequestHostFromHeaders } from '@/lib/request-origin';
import { getSigningSecrets } from '@/lib/two-factor-session';
import {
  backendApiGatewayHosts,
  configuredBackendApiCookieDomain,
  isHostUnderCookieDomain,
} from './config';

export const BACKEND_API_AUTH_SCOPE_COOKIE = 'canopy.backend_api_auth_scope';
export const BOUND_SCOPE_MARKER_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;
export const BACKEND_API_AUTH_SCOPE_PARENT_DOMAIN = 'parent-domain';
export const BACKEND_API_SESSION_SCOPE_HEADER =
  'x-canopy-backend-api-session-scope';

const SESSION_SCOPE_HEADER_LABEL =
  'canopy.backend-api-session-scope.v1:parent-domain';
const SCOPE_MARKER_LABEL = 'canopy.backend-api-scope-marker.v1:';
const BOUND_MARKER_PREFIX = `${BACKEND_API_AUTH_SCOPE_PARENT_DOMAIN}.`;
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

export function sessionScopeHeaderValue(): string | null {
  const secret = getSigningSecrets()[0];
  return secret ? headerValueFor(secret) : null;
}

export function isTrustedSessionScopeHeader(value: string | null): boolean {
  if (!value) return false;
  return getSigningSecrets().some((secret) =>
    constantTimeEqual(value, headerValueFor(secret)),
  );
}

export function scopeMarkerFor(sessionToken: string): string | null {
  const secret = getSigningSecrets()[0];
  return secret ? markerFor(secret, sessionToken) : null;
}

export function scopeMarkerMatches(
  value: string | undefined,
  sessionToken: string,
): boolean {
  if (!value || !BOUND_MARKER_PATTERN.test(value)) return false;
  return getSigningSecrets().some((secret) =>
    constantTimeEqual(value, markerFor(secret, sessionToken)),
  );
}

export function isParentDomainScopeMarkerValue(
  value: string | undefined,
): boolean {
  return (
    value === BACKEND_API_AUTH_SCOPE_PARENT_DOMAIN ||
    (value !== undefined && BOUND_MARKER_PATTERN.test(value))
  );
}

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

export interface SessionCookieNames {
  sessionToken: string;
  sessionData: string;
  dontRememberToken: string;
}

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
