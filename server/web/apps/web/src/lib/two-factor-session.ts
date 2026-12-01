import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  BETTER_AUTH_COOKIES,
  TWO_FACTOR_VERIFIED_COOKIE,
  TWO_FACTOR_VERIFIED_HEADER,
  TWO_FACTOR_VERIFIED_TRUST_MAX_AGE_SECONDS,
} from '@/lib/account-api-contracts';
import {
  backendApiGatewayHosts,
  configuredBackendApiCookieDomain,
  isBackendApiGatewayIngress,
  isHostUnderCookieDomain,
} from '@/lib/backend-api/config';
import {
  activeBetterAuthCookieNames,
  BETTER_AUTH_SESSION_EXPIRES_IN_SECONDS,
} from '@/lib/better-auth-cookie-names';
import { readAllCookieValues, readFirstCookieValue } from '@/lib/cookie-header';
import { getRawRequestHostFromHeaders } from '@/lib/request-origin';

interface TwoFactorSessionPayload {
  version: 1;
  userId: number;
  sessionTokenHash: string;
  trusted: boolean;
  createdAt: string;
}

function getHeaders(requestOrHeaders: Request | Headers): Headers {
  return requestOrHeaders instanceof Headers
    ? requestOrHeaders
    : requestOrHeaders.headers;
}

/**
 * The session token Better Auth authenticates with: the first copy of the
 * session cookie in the family this environment writes
 * (`activeBetterAuthCookieNames`). A copy under the other family's name was
 * not written by Better Auth here and must not shadow the real session.
 */
export function getSessionTokenFromRequest(
  requestOrHeaders: Request | Headers,
): string | null {
  return (
    readFirstCookieValue(
      getHeaders(requestOrHeaders).get('cookie'),
      activeBetterAuthCookieNames().sessionToken,
    ) ?? null
  );
}

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('base64url');
}

function encodePayload(payload: TwoFactorSessionPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodePayload(encoded: string): TwoFactorSessionPayload | null {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    );

    if (!isTwoFactorSessionPayload(parsed)) {
      return null;
    }

    return parsed;
  } catch {
    return null;
  }
}

function isTwoFactorSessionPayload(
  value: unknown,
): value is TwoFactorSessionPayload {
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    value.version === 1 &&
    'userId' in value &&
    typeof value.userId === 'number' &&
    'sessionTokenHash' in value &&
    typeof value.sessionTokenHash === 'string' &&
    'trusted' in value &&
    typeof value.trusted === 'boolean' &&
    'createdAt' in value &&
    typeof value.createdAt === 'string'
  );
}

function isExpiredTrustedPayload(payload: TwoFactorSessionPayload): boolean {
  if (!payload.trusted) {
    return false;
  }

  const createdAtMs = Date.parse(payload.createdAt);
  if (!Number.isFinite(createdAtMs)) {
    return true;
  }

  return (
    Date.now() - createdAtMs > TWO_FACTOR_VERIFIED_TRUST_MAX_AGE_SECONDS * 1000
  );
}

function parseAuthSecrets(): string[] {
  const secrets = process.env.BETTER_AUTH_SECRETS;
  if (!secrets) {
    return [];
  }

  return secrets
    .split(',')
    .map((entry) => entry.trim())
    .map((entry) => {
      const separator = entry.indexOf(':');
      return separator === -1 ? '' : entry.slice(separator + 1).trim();
    })
    .filter(Boolean);
}

export function getSigningSecrets(): string[] {
  const secrets = parseAuthSecrets();
  const legacySecret = process.env.BETTER_AUTH_SECRET;

  if (legacySecret) {
    secrets.push(legacySecret);
  }

  return secrets;
}

function sign(encodedPayload: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(encodedPayload, 'utf8')
    .digest('base64url');
}

function constantTimeEqual(a: string, b: string): boolean {
  const aBuffer = Buffer.from(a);
  const bBuffer = Buffer.from(b);
  return aBuffer.length === bBuffer.length && timingSafeEqual(aBuffer, bBuffer);
}

export function createTwoFactorCookieValue(input: {
  userId: number;
  sessionToken: string;
  trusted: boolean;
}): string {
  const signingSecret = getSigningSecrets()[0];
  if (!signingSecret) {
    throw new Error(
      'BETTER_AUTH_SECRET or BETTER_AUTH_SECRETS must be configured to sign 2FA session cookies',
    );
  }

  const encodedPayload = encodePayload({
    version: 1,
    userId: input.userId,
    sessionTokenHash: hashSessionToken(input.sessionToken),
    trusted: input.trusted,
    createdAt: new Date().toISOString(),
  });
  const signature = sign(encodedPayload, signingSecret);
  return `${encodedPayload}.${signature}`;
}

/** The payload of a well-formed, correctly signed, unexpired proof. */
function readSignedPayload(
  cookieValue: string | undefined,
): TwoFactorSessionPayload | null {
  if (!cookieValue) {
    return null;
  }

  const [encodedPayload, signature, extra] = cookieValue.split('.');
  if (!encodedPayload || !signature || extra !== undefined) {
    return null;
  }

  const payload = decodePayload(encodedPayload);
  if (!payload || isExpiredTrustedPayload(payload)) {
    return null;
  }

  return getSigningSecrets().some((secret) =>
    constantTimeEqual(signature, sign(encodedPayload, secret)),
  )
    ? payload
    : null;
}

export function verifyTwoFactorCookieValue(input: {
  cookieValue: string | undefined;
  userId: number;
  sessionToken: string;
  disallowTrusted?: boolean;
}): boolean {
  const payload = readSignedPayload(input.cookieValue);
  if (!payload || payload.userId !== input.userId) {
    return false;
  }

  // A trusted proof intentionally skips the session-token binding below, so it
  // validates for any of the user's session tokens. Callers that require the
  // proof to be bound to one specific token (the bearer/header path, where the
  // mobile flow only ever mints trusted:false proofs) pass disallowTrusted to
  // refuse a trusted proof outright rather than honor a session-unbound one.
  if (input.disallowTrusted && payload.trusted) {
    return false;
  }

  return (
    payload.trusted ||
    payload.sessionTokenHash === hashSessionToken(input.sessionToken)
  );
}

function buildTwoFactorCookie(input: {
  value: string;
  trusted: boolean;
  domain: string | undefined;
  /** Overrides a trusted proof's full lifetime. */
  maxAge?: number;
}): string {
  const attributes = [
    `${TWO_FACTOR_VERIFIED_COOKIE}=${input.value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
  ];

  if (input.domain) {
    attributes.push(`Domain=${input.domain}`);
  }

  if (input.trusted) {
    attributes.push(
      `Max-Age=${input.maxAge ?? TWO_FACTOR_VERIFIED_TRUST_MAX_AGE_SECONDS}`,
    );
  }

  if (process.env.NODE_ENV === 'production') {
    attributes.push('Secure');
  }

  return attributes.join('; ');
}

function buildExpiredTwoFactorCookie(domain?: string): string {
  const attributes = [
    `${TWO_FACTOR_VERIFIED_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];

  if (domain) {
    attributes.push(`Domain=${domain}`);
  }

  if (process.env.NODE_ENV === 'production') {
    attributes.push('Secure');
  }

  return attributes.join('; ');
}

/**
 * Parent domain the proof may live at. Only while gateway hosts are
 * configured, the one state in which sessions legitimately exist in both
 * cookie scopes; otherwise the proof stays host-only as before.
 */
function twoFactorProofParentDomain(): string | undefined {
  const domain = configuredBackendApiCookieDomain();
  return domain && backendApiGatewayHosts().length > 0 ? domain : undefined;
}

/**
 * Whether a session cookie `Domain` attribute is the configured parent domain
 * (case-insensitive, leading dot ignored). Any other value, or none, is a
 * host-only scope for this purpose.
 */
export function sessionScopeForCookieDomain(
  domain: string | undefined,
): 'host' | 'parent' {
  const parent = twoFactorProofParentDomain();
  if (!parent || !domain) return 'host';
  return normalizeCookieDomain(domain) === normalizeCookieDomain(parent)
    ? 'parent'
    : 'host';
}

function normalizeCookieDomain(domain: string): string {
  return domain.trim().replace(/^\./, '').toLowerCase();
}

/**
 * Scope of the Better Auth session-token cookie in a set of Set-Cookie
 * strings: `parent` when it carries the parent `Domain`, `host` otherwise, and
 * `undefined` when none of them sets a session token.
 */
export function sessionScopeFromSetCookies(
  setCookies: string[],
): 'host' | 'parent' | undefined {
  for (const setCookie of setCookies) {
    const [nameValue, ...attributes] = setCookie.split(';');
    const name = nameValue.slice(0, Math.max(nameValue.indexOf('='), 0)).trim();
    if (
      name !== BETTER_AUTH_COOKIES.sessionToken &&
      name !== BETTER_AUTH_COOKIES.sessionTokenSecure
    ) {
      continue;
    }
    let domain: string | undefined;
    for (const attribute of attributes) {
      const separator = attribute.indexOf('=');
      if (
        separator > 0 &&
        attribute.slice(0, separator).trim().toLowerCase() === 'domain'
      ) {
        domain = attribute.slice(separator + 1).trim();
      }
    }
    return sessionScopeForCookieDomain(domain);
  }
  return undefined;
}

/**
 * Set-Cookie values that issue a proof for this request. A proof follows the
 * cookie scope of the session it is bound to; `sessionScope` is the scope of
 * the session cookie written in the same response, when there is one.
 *
 * - Gateway hosts unset: one host-only proof, as before.
 * - Gateway ingress: a parent-domain proof, since that instance writes
 *   parent-domain sessions.
 * - A brand host outside the parent domain: host-only; it cannot share the
 *   parent's cookies.
 * - A brand host under the parent domain: the session's scope. A parent-domain
 *   proof also expires the host-only copy. With no session cookie in the
 *   response (a re-verification), the existing session may live in either
 *   scope, so a proof is written in both. The gate accepts any valid copy, and
 *   each copy is useless without its session.
 */
export function buildTwoFactorProofCookies(
  headers: Headers,
  input: {
    value: string;
    trusted: boolean;
    sessionScope?: 'host' | 'parent';
  },
): string[] {
  const proof = (domain: string | undefined) =>
    buildTwoFactorCookie({
      value: input.value,
      trusted: input.trusted,
      domain,
    });
  const parent = twoFactorProofParentDomain();
  if (!parent) return [proof(undefined)];
  if (isBackendApiGatewayIngress(headers)) {
    return [proof(input.sessionScope === 'host' ? undefined : parent)];
  }
  if (
    !isHostUnderCookieDomain(getRawRequestHostFromHeaders({ headers }), parent)
  ) {
    return [proof(undefined)];
  }
  if (input.sessionScope === 'parent') {
    return [buildExpiredTwoFactorCookie(), proof(parent)];
  }
  if (input.sessionScope === 'host') return [proof(undefined)];
  return [proof(undefined), proof(parent)];
}

/**
 * Set-Cookie values that move this request's 2FA proof to `domain` together
 * with the session the proxy is moving there (raw token `sessionToken`).
 *
 * A copy may move when it is signed and unexpired and either bound to that
 * session token or trusted: a trusted proof is already valid for any session
 * of its user, and the gate still checks the user. Any other copy stays where
 * it is: a moved proof reaches more hosts but gains no authority. The parent
 * domain holds one copy: one bound to this session is preferred over a
 * trusted one, unless a trusted copy of the same user exists, which is just as
 * valid for this session and longer-lived. The host-only copy is expired only
 * when every copy the browser sent equals the moved one; otherwise it may hold
 * a trusted copy or another user's valid proof, which must not be dropped.
 *
 * A moved trusted proof's Max-Age is its remaining trust, which ends 30 days
 * after the signed `createdAt` (`isExpiredTrustedPayload`). A trusted copy
 * with under a second left does not move: `Max-Age=0` would expire it.
 */
export function buildMovedTwoFactorProofCookies(
  headers: Headers,
  domain: string,
  sessionToken: string,
): string[] {
  const sessionTokenHash = hashSessionToken(sessionToken);
  const copies = getTwoFactorCookiesFromHeaders(headers).map((value) => ({
    value,
    payload: readSignedPayload(value),
  }));
  const trustLeftSeconds = (createdAt: string): number =>
    Math.floor(
      (Date.parse(createdAt) +
        TWO_FACTOR_VERIFIED_TRUST_MAX_AGE_SECONDS * 1000 -
        Date.now()) /
        1000,
    );
  const movable = copies.filter(
    ({ payload }) =>
      payload !== null &&
      (payload.trusted
        ? trustLeftSeconds(payload.createdAt) >= 1
        : payload.sessionTokenHash === sessionTokenHash),
  );
  const bound = movable.find(
    ({ payload }) => payload?.sessionTokenHash === sessionTokenHash,
  );
  // A same-user trusted copy keeps "trust this device", but only when it
  // outlives the moved session cookie; otherwise the gateway would lose the
  // proof while the session is still valid, so the bound copy moves instead.
  const chosen =
    (bound?.payload &&
      movable.find(
        ({ payload }) =>
          payload?.trusted &&
          payload.userId === bound.payload?.userId &&
          trustLeftSeconds(payload.createdAt) >=
            BETTER_AUTH_SESSION_EXPIRES_IN_SECONDS,
      )) ||
    bound ||
    movable[0];
  if (!chosen?.payload) return [];
  const { trusted, createdAt } = chosen.payload;
  return [
    ...(copies.every(({ value }) => value === chosen.value)
      ? [buildExpiredTwoFactorCookie()]
      : []),
    buildTwoFactorCookie({
      value: chosen.value,
      trusted,
      domain,
      maxAge: trusted ? trustLeftSeconds(createdAt) : undefined,
    }),
  ];
}

/** Set-Cookie values that expire the proof in every scope it may live in. */
export function buildExpiredTwoFactorProofCookies(): string[] {
  const domain = twoFactorProofParentDomain();
  return domain
    ? [buildExpiredTwoFactorCookie(), buildExpiredTwoFactorCookie(domain)]
    : [buildExpiredTwoFactorCookie()];
}

/** Every proof copy the browser sent, in header order. */
export function getTwoFactorCookiesFromHeaders(headers: Headers): string[] {
  return readAllCookieValues(headers.get('cookie'), TWO_FACTOR_VERIFIED_COOKIE);
}

export function getBearerTokenFromHeaders(
  requestOrHeaders: Request | Headers,
): string | null {
  const authorization = getHeaders(requestOrHeaders).get('authorization');
  if (!authorization) {
    return null;
  }

  const [scheme, token, ...rest] = authorization.trim().split(/\s+/);
  if (scheme.toLowerCase() !== 'bearer' || !token || rest.length > 0) {
    return null;
  }

  return token;
}

export function getTwoFactorProofFromHeaders(
  requestOrHeaders: Request | Headers,
): string | undefined {
  return (
    getHeaders(requestOrHeaders).get(TWO_FACTOR_VERIFIED_HEADER) ?? undefined
  );
}

// Reads a single cookie value by name. Shared so callers that need one specific
// cookie do not each reimplement cookie-header parsing. Last-wins on purpose,
// as before the first-wins readers existed: it serves non-Better-Auth cookies
// such as the mobile OAuth nonce. Session and proof readers use first-wins
// (`readFirstCookieValue`) or all copies (`readAllCookieValues`) instead.
export function readCookieValue(
  requestOrHeaders: Request | Headers,
  name: string,
): string | null {
  return (
    readAllCookieValues(getHeaders(requestOrHeaders).get('cookie'), name).at(
      -1,
    ) ?? null
  );
}
