import { z } from 'zod';
import { APIError } from 'better-auth/api';
import { safeErrorMeta } from '@canopy/backend-logging';
import { requireRequestBudget } from '@/lib/auth/security-state';
import {
  emittedCookie,
  readSignedAuthCookie,
} from '@/lib/auth/signed-auth-cookie';
import {
  getFreshSessionUser,
  hasSatisfiedTwoFactorGate,
} from '@/lib/account/auth-gate-service';
import { consumeTwoFactorRateLimitForKey } from '@/lib/account/two-factor-session-service';
import {
  SOCIAL_PROVIDER_IDS,
  UD_PROVIDER_ID,
  type UdProviderId,
  type SocialProviderId,
} from '@/lib/account-api-contracts';
import { hashApiKey } from '@/lib/api-keys';
import {
  browserSocialProviders,
  isAppleSignInConfigured,
} from '@/lib/auth/social-providers';
import {
  GUEST_LINK_MERGE_FAILED_EVENT,
  handleAnonymousAccountLink,
} from '@/lib/auth-anonymous-link-hook';
// Env-driven `auth`, not `authForRequest`: mobile flows build provider
// callbacks that must match URLs already registered for the env switch, and
// return bearer tokens rather than browser cookies.
import { auth } from '@/lib/auth';
import { resolveBrandById, resolveBrandFromHost } from '@/lib/brand';
import { loggerFor } from '@/lib/logger';
import { resolveTrustedOrigin } from '@/lib/request-origin';
import {
  backendApiCookieDomain,
  LOCAL_BACKEND_API_BASE,
  resolveBackendApiBase,
} from '@/lib/backend-api/config';
import {
  isMobileOAuthAppLinkHost,
  resolveAndroidAppLinkBrand,
  MOBILE_OAUTH_APP_LINK_PATH,
} from '@/lib/mobile/androidAppLinks';
import { consumeMobileOAuthRateLimit } from '@/lib/mobile/rate-limit';
import { getRequestLog } from '@/lib/observability/request-context';
import { prisma } from '@/lib/prisma';
import { oauthStateVerificationIdentifier } from '@/lib/oauth-state-identifier';
import { isUdMobileSignInOffered } from '@/lib/mobile/sign-in-options';
import {
  createTwoFactorCookieValue,
  readCookieValue,
} from '@/lib/two-factor-session';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

const logger = loggerFor('mobile-oauth-service');

const UD_GENERIC_OAUTH_CALLBACK_PATH = `/api/auth/oauth2/callback/${UD_PROVIDER_ID}`;
const MOBILE_OAUTH_ERROR_PATH = '/api/mobile/oauth-error';
const LEGACY_MOBILE_FRONTEND_ORIGIN = 'https://code.unstoppabledomains.com';
const MOBILE_FRONTEND_ORIGIN_PARAM = 'frontend_origin';

export const MOBILE_OAUTH_CODE_TTL_MS = 2 * 60 * 1000;
export const MOBILE_OAUTH_CODE_BYTES = 32;

// The browser leg — oauth-start, the provider's own sign-in, oauth-complete —
// is a human interaction: typing a provider password on a phone, fetching a
// TOTP, tapping through a consent screen. It must not share the exchange-code
// budget above, which covers a single app-to-server round trip. It did, and in
// production a third of sign-in attempts never reached a token exchange, with
// completions arriving three and four minutes after their start and failing on
// a bare `invalid_flow`.
//
// Ten minutes is chosen so this is never the binding constraint. The real
// ceiling is upstream and is ~5 minutes: `create-context.mjs` resolves
// `storeStateStrategy` to `options.account?.storeStateStrategy || (options.database
// ? 'database' : 'cookie')`, and `lib/auth.ts` supplies a Prisma adapter with no
// override — so this app takes the **database** branch, where
// `better-auth/dist/state.mjs` mints the state cookie with `maxAge: 300` and then
// requires it back (`skipStateCookieCheck` is unset). Past 300s the provider
// callback fails with `state_security_mismatch` and never reaches
// `oauth-complete`. (The `maxAge: 600` in that same file belongs to the *cookie*
// strategy, which this app does not use.)
//
// Consequence worth knowing before reading any dashboard: `browserLegMs` can
// never exceed ~300s, because a slower leg is rejected upstream. The 5-10 minute
// band is the worst experience in the system — a generic web error page, no deep
// link back to the app, no telemetry — and closing it means an
// `onAPIError.errorURL` or a longer state-cookie lifetime, not a change here.
//
// Trade-off: flow rows also live 5x longer before the opportunistic reaper in
// `resolveMobileOAuthStart` can collect them, and that reaper plus the one in
// `exchangeMobileOAuthCode` are the only things that delete from this table —
// there is no scheduled sweeper. Immaterial at current volume (tens of starts a
// day), but the steady-state count of abandoned rows scales with this constant.
export const MOBILE_OAUTH_BROWSER_LEG_TTL_MS = 10 * 60 * 1000;

// The 2FA challenge gives the user time to open their authenticator and enter a
// code, so it outlives the 2-minute exchange-code window — but stays within
// Better Auth's 10-minute temporary two-factor cookie lifetime.
export const MOBILE_OAUTH_TWO_FACTOR_CHALLENGE_TTL_MS = 5 * 60 * 1000;

// PKCE (RFC 7636), S256 only. An S256 challenge is the base64url SHA-256 of the
// verifier: exactly 43 characters of the base64url alphabet. The verifier is
// 43–128 characters of the unreserved set. Binding the exchange code to an
// app-held verifier stops another app that intercepts the callback from
// redeeming its exchange code (RFC 8252 §8.1).
const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

const MOBILE_DEEP_LINK_HOST = 'auth';
const MOBILE_DEEP_LINK_PATHS = new Set(['', '/', '/done']);
const MOBILE_OAUTH_ENCRYPTION_INFO = 'mobile-oauth-session-token';
const ALLOWED_FORWARDED_PROTOCOLS = new Set(['http', 'https']);

// Server-issued nonce that binds oauth-complete to the browser session that ran
// oauth-start. Set as an httpOnly, SameSite=Lax cookie at start and required
// back (matching the flow's stored hash) at complete. An attacker who initiates
// a flow cannot plant this cookie in a victim's browser, so a CSRFed browser
// cannot complete an attacker-initiated flow and hand over the victim's token.
export const MOBILE_OAUTH_NONCE_COOKIE = 'mobile_oauth_nonce';
const MOBILE_OAUTH_NONCE_COOKIE_PATH = '/api/mobile';

/**
 * Per-flow name for the browser-nonce cookie.
 *
 * One fixed cookie name made concurrent attempts mutually destructive: a second
 * `oauth-start` overwrote the first flow's nonce, so a user who tapped sign-in
 * again while the original tab was still open could never complete the original
 * attempt — the retry silently burned it. Deriving the name from the flow's
 * start code gives every attempt its own cookie. The name is not a secret (the
 * start code already travels in the callback URL); the cookie *value* remains
 * the secret checked against the flow's stored hash.
 *
 * The trade-off is that each abandoned attempt leaves its own cookie until the
 * browser leg expires, where one shared name self-pruned. They are `Path`-scoped
 * to `/api/mobile` and ~79 bytes each (19-char prefix + 16 hex + `=` + 43-char
 * value), so reaching nginx's default 8 KB header buffer takes on the order of a
 * hundred abandoned starts inside one ten-minute window.
 *
 * Nothing structurally caps that today, and the honest statement of the gap is:
 * `oauth-start` is an unauthenticated GET and is **not** rate limited
 * (`consumeMobileOAuthRateLimit` guards only the token exchange), and only the
 * *provider-side* cancel is cleaned up eagerly, by `resolveMobileOAuthError`.
 * Every other abandonment — closing the tab, losing the network, or just
 * re-tapping sign-in — waits out the full TTL. The consequences stay
 * self-inflicted and self-healing, since the request that would break first is
 * that same browser's own `oauth-complete`, and it recovers on its own within
 * ten minutes.
 *
 * A real cap without new infrastructure is to evict at `oauth-start`: read the
 * inbound `Cookie` header and expire all but the newest few
 * `mobile_oauth_nonce_*`. It is deliberately not done here because cookie
 * ordering in that header is not specified, so "newest" needs a timestamp the
 * cookie does not currently carry — a design change, not a one-liner.
 */
export function mobileOAuthNonceCookieName(startCode: string): string {
  // Domain-separated so this never becomes a truncated copy of the row's
  // `startCodeHash` unique key; the two uses must be free to diverge.
  return `${MOBILE_OAUTH_NONCE_COOKIE}_${hashApiKey(
    `nonce-cookie:${startCode}`,
  ).slice(0, 16)}`;
}

export class MobileOAuthServiceError extends Error {
  public readonly retryAfterSeconds?: number;

  constructor(
    public readonly status: 400 | 429,
    message: string,
    options: { retryAfterSeconds?: number } = {},
  ) {
    super(message);
    this.name = 'MobileOAuthServiceError';
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

type MobileOAuthCompleteOutcome =
  | 'completed'
  | 'two_factor_required'
  | 'flow_not_found'
  | 'redirect_mismatch'
  | 'flow_already_completed'
  | 'flow_expired'
  | 'nonce_missing'
  | 'nonce_mismatch'
  | 'no_session'
  | 'completion_race'
  | 'provider_error';

/**
 * The one server-side record of which completion branch ran.
 *
 * `oauth-complete` answers every outcome with the same 302 and puts the reason
 * only in the deep link handed to the browser, so the access log cannot tell a
 * successful sign-in from an expired flow — failures were only inferable from a
 * completion with no follow-up token exchange. `browserLegMs` is how long the
 * human leg actually took, which is what shows whether the deadline is set
 * sanely. Never log the start code, the nonce, the session token, or the user.
 *
 * Emitted through `getRequestLog()`, not the module logger, so the line carries
 * the `requestId` its `mobileRoute` wrapper already stamps on
 * `mobile.request_received`/`_succeeded` and the three can be joined. Outside a
 * request context (unit tests, direct service calls) that falls back to the
 * module logger, so callers need no changes.
 *
 * Covers the completion path plus the provider-cancel path in
 * `resolveMobileOAuthError`, which has no flow row to measure and so reports no
 * `browserLegMs`.
 *
 * It does NOT cover a Better Auth `parseState` failure — notably its own
 * ten-minute state expiry (`better-auth/dist/state.mjs`) and `state_not_found`.
 * Both redirect to `onAPIError?.errorURL || ${baseURL}/error` — the expiry via
 * the catch in `dist/oauth2/state.mjs`, `state_not_found` via
 * `dist/api/routes/callback.mjs` — never to this flow's `errorCallbackURL`, and
 * `lib/auth.ts` sets no `onAPIError.errorURL` — so the user is left on a generic web
 * error page with no deep link back to the app and no line here. Under this
 * app's database state strategy that boundary is ~5 minutes, not the browser-leg
 * TTL — see `MOBILE_OAUTH_BROWSER_LEG_TTL_MS`. Read any outcome distribution as
 * a floor, not a census.
 *
 * `provider_error` in particular is emitted with no validation at all (see
 * `resolveMobileOAuthError`), so it is forgeable by an unauthenticated caller.
 */
function logCompleteOutcome(
  outcome: MobileOAuthCompleteOutcome,
  flowCreatedAt?: Date | null,
  providerError?: string,
): void {
  const metadata: {
    outcome: MobileOAuthCompleteOutcome;
    browserLegMs?: number;
    providerError?: string;
  } = { outcome };
  if (flowCreatedAt instanceof Date) {
    metadata.browserLegMs = Date.now() - flowCreatedAt.getTime();
  }
  if (providerError) {
    metadata.providerError = providerError;
  }
  const log = getRequestLog();
  // A user backing out is routine, and it is the most common abandonment — at
  // warn it would be the loudest line in this namespace and would trip alerting
  // keyed on severity >= WARNING. A genuine provider fault still warns.
  //
  // Compared case-sensitively on purpose: RFC 6749 §4.1.2.1 defines the literal
  // as lowercase and both providers emit it that way, and a hypothetical
  // `Access_Denied` fails safe here (warn instead of info).
  const routine =
    outcome === 'completed' ||
    outcome === 'two_factor_required' ||
    (outcome === 'provider_error' && providerError === 'access_denied');
  if (routine) {
    log.info('mobile_oauth.complete_outcome', metadata);
    return;
  }
  log.warn('mobile_oauth.complete_outcome', metadata);
}

function invalidCode(): never {
  throw new MobileOAuthServiceError(
    400,
    'Authorization code is invalid or expired',
  );
}

function isSupportedProvider(
  value: string | null,
): value is SocialProviderId | UdProviderId {
  return (
    value === UD_PROVIDER_ID ||
    (value !== null && SOCIAL_PROVIDER_IDS.some((id) => id === value))
  );
}

/**
 * A known social provider this deployment hasn't configured, so it isn't
 * registered (CAN-7959). UD has its own availability check below.
 */
function isUnconfiguredSocialProvider(
  provider: SocialProviderId | UdProviderId,
): boolean {
  return (
    provider !== UD_PROVIDER_ID && !browserSocialProviders().includes(provider)
  );
}

interface MobileRedirectPolicy {
  scheme: string;
  appLinkHost: string | null;
}

// The custom callback scheme is the active brand's `internalName`. It remains
// accepted on allowlisted hosts while iOS releases depend on it; production
// Android releases use the claimed HTTPS URL instead. Remove custom-scheme
// acceptance on those hosts once iOS Universal Links replace that dependency.
// The claimed URL must use the same allowlisted host that received this request
// so staging and production flows cannot cross.
function resolveMobileRedirectPolicy(
  request: Request,
): MobileRedirectPolicy | null {
  const delegatedFrontendOrigin = resolveDelegatedLegacyFrontendOrigin(request);
  const hostHeader = delegatedFrontendOrigin
    ? new URL(delegatedFrontendOrigin).host
    : request.headers.get('host');
  const host = hostHeader?.toLowerCase().replace(/:\d+$/, '') ?? null;
  const appLinkBrand = resolveAndroidAppLinkBrand(host);
  // The retired production hostname is no longer a general serving host, but
  // shipped Android clients still return through its explicitly allowlisted
  // `/api/mobile/**` routes during the compatibility window.
  const brand =
    resolveBrandFromHost(hostHeader) ??
    (appLinkBrand ? resolveBrandById(appLinkBrand.id) : null);
  if (!brand) return null;

  return {
    scheme: brand.internalName,
    appLinkHost: appLinkBrand?.id === brand.id ? host : null,
  };
}

// Result params the server appends to the deep link. The app-supplied redirect
// must not carry any of them — compared case-insensitively so a variant like
// `Token=` cannot slip a value past the check that a case-insensitive native
// parser would then read as the real `token`. Other app params (e.g. `source`)
// are still allowed and preserved.
const RESERVED_DEEP_LINK_PARAMS = new Set([
  'token',
  'code',
  'error',
  'challenge',
]);

function hasReservedDeepLinkParam(params: URLSearchParams): boolean {
  for (const key of params.keys()) {
    if (RESERVED_DEEP_LINK_PARAMS.has(key.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function parseAllowedRedirect(
  redirect: string,
  policy: MobileRedirectPolicy,
): URL | null {
  try {
    const url = new URL(redirect);
    // Reject userinfo and fragment outright: app callbacks never use them, and
    // each is a place an attacker could smuggle a value the native parser
    // consumes past a query-only guard.
    if (
      url.username !== '' ||
      url.password !== '' ||
      url.hash !== '' ||
      hasReservedDeepLinkParam(url.searchParams)
    ) {
      return null;
    }

    const isCustomSchemeCallback =
      url.protocol === `${policy.scheme}:` &&
      url.hostname === MOBILE_DEEP_LINK_HOST &&
      url.port === '' &&
      MOBILE_DEEP_LINK_PATHS.has(url.pathname);
    const isHttpsAppLinkCallback =
      policy.appLinkHost !== null &&
      url.protocol === 'https:' &&
      url.hostname === policy.appLinkHost &&
      url.port === '' &&
      url.pathname === MOBILE_OAUTH_APP_LINK_PATH;
    if (!isCustomSchemeCallback && !isHttpsAppLinkCallback) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

function appendDeepLinkResult(
  target: string,
  key: string,
  value: string,
  policy: MobileRedirectPolicy,
): string {
  const url = parseAllowedRedirect(target, policy);
  if (!url) {
    return `${policy.scheme}://auth?error=invalid_redirect`;
  }
  url.searchParams.set(key, value);
  return url.toString();
}

// Same guard as appendDeepLinkResult but sets several result params in one pass
// (the two-factor deep link carries both `error` and `challenge`).
function appendDeepLinkResults(
  target: string,
  entries: ReadonlyArray<readonly [string, string]>,
  policy: MobileRedirectPolicy,
): string {
  const url = parseAllowedRedirect(target, policy);
  if (!url) {
    return `${policy.scheme}://auth?error=invalid_redirect`;
  }
  for (const [key, value] of entries) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

function deepLinkResponse(
  location: string,
  setCookies: string[] = [],
): Response {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    Location: location,
  });
  for (const cookie of setCookies) {
    headers.append('Set-Cookie', cookie);
  }
  return new Response(null, { status: 302, headers });
}

function forwardSetCookies(from: Headers, to: Headers): void {
  for (const cookie of from.getSetCookie()) {
    to.append('Set-Cookie', cookie);
  }
}

// Secure is only added over HTTPS so local http development still receives the
// cookie; production always serves the mobile endpoints over HTTPS.
function mobileNonceCookiePath(request: Request): string {
  if (resolveDelegatedLegacyFrontendOrigin(request)) {
    const backendBase = resolveBackendApiBase();
    if (backendBase !== LOCAL_BACKEND_API_BASE) {
      const prefixPath = new URL(backendBase).pathname.replace(/\/+$/, '');
      return `${prefixPath}/mobile` || '/mobile';
    }
  }
  return MOBILE_OAUTH_NONCE_COOKIE_PATH;
}

function nonceCookieAttributes(request: Request): string[] {
  const attributes = [
    `Path=${mobileNonceCookiePath(request)}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (new URL(request.url).protocol === 'https:') {
    attributes.push('Secure');
  }
  return attributes;
}

// Deliberately the browser-leg TTL and not the ~300s upstream ceiling. Pinning
// the cookie to 300s would halve the worst-case accumulation, but it would make
// this cookie the binding constraint the moment that upstream limit is raised
// (e.g. via `account.skipStateCookieCheck`) — the exact thing the 10-minute row
// TTL is chosen to avoid. Revisit together with the eviction cap, not alone.
function buildNonceCookie(
  request: Request,
  name: string,
  nonce: string,
): string {
  return [
    `${name}=${nonce}`,
    ...nonceCookieAttributes(request),
    `Max-Age=${Math.floor(MOBILE_OAUTH_BROWSER_LEG_TTL_MS / 1000)}`,
  ].join('; ');
}

function clearNonceCookie(request: Request, name: string): string {
  return [`${name}=`, ...nonceCookieAttributes(request), 'Max-Age=0'].join(
    '; ',
  );
}

// Clears this flow's cookie plus the pre-per-flow fixed name, so a cookie left
// by an older release cannot outlive the flow it belonged to.
function clearNonceCookies(request: Request, startCode: string): string[] {
  return [
    clearNonceCookie(request, mobileOAuthNonceCookieName(startCode)),
    clearNonceCookie(request, MOBILE_OAUTH_NONCE_COOKIE),
  ];
}

function readBrowserNonce(request: Request, startCode: string): string | null {
  return (
    readCookieValue(request, mobileOAuthNonceCookieName(startCode)) ??
    // Flows started before per-flow names shipped still carry the fixed name.
    // Those cookies expire with the browser leg, so this fallback can be
    // dropped a release after deploy.
    readCookieValue(request, MOBILE_OAUTH_NONCE_COOKIE)
  );
}

function browserNonceMatches(nonce: string, storedHash: string): boolean {
  const derived = Buffer.from(hashApiKey(nonce));
  const stored = Buffer.from(storedHash);
  return derived.length === stored.length && timingSafeEqual(derived, stored);
}

export function buildCleanAuthHeaders(request: Request): Headers {
  const cleanHeaders = new Headers();
  const userAgent = request.headers.get('user-agent');
  if (userAgent) {
    cleanHeaders.set('user-agent', userAgent);
  }
  const host = sanitizeHostAuthority(request.headers.get('host'));
  if (host) {
    cleanHeaders.set('host', host);
  }
  const forwardedHost = sanitizeHostAuthority(
    request.headers.get('x-forwarded-host'),
  );
  if (forwardedHost) {
    cleanHeaders.set('x-forwarded-host', forwardedHost);
  }
  const forwardedProto = sanitizeForwardedProtocol(
    request.headers.get('x-forwarded-proto'),
  );
  if (forwardedProto) {
    cleanHeaders.set('x-forwarded-proto', forwardedProto);
  }
  return cleanHeaders;
}

function firstHeaderValue(value: string | null): string | null {
  const first = value?.split(',')[0]?.trim();
  return first ? first : null;
}

function bracketBareIpv6(host: string): string {
  if (!host.startsWith('[') && (host.match(/:/g)?.length ?? 0) > 1) {
    return `[${host}]`;
  }
  return host;
}

function sanitizeHostAuthority(value: string | null): string | null {
  const host = firstHeaderValue(value);
  if (!host) {
    return null;
  }
  try {
    const url = new URL(`http://${bracketBareIpv6(host)}`);
    if (
      url.username !== '' ||
      url.password !== '' ||
      url.pathname !== '/' ||
      url.search !== '' ||
      url.hash !== ''
    ) {
      return null;
    }
    return url.host;
  } catch {
    return null;
  }
}

function sanitizeForwardedProtocol(value: string | null): string | null {
  const protocol = firstHeaderValue(value)?.toLowerCase().replace(/:$/, '');
  return protocol && ALLOWED_FORWARDED_PROTOCOLS.has(protocol)
    ? protocol
    : null;
}

function resolveMobileAllowedOrigin(candidate: string): string | null {
  const trustedOrigin = resolveTrustedOrigin(candidate);
  if (trustedOrigin !== null) return trustedOrigin;

  try {
    const url = new URL(candidate);
    return url.protocol === 'https:' &&
      url.username === '' &&
      url.password === '' &&
      url.port === '' &&
      isMobileOAuthAppLinkHost(url.hostname)
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

function resolveRequestPublicOrigin(request: Request): string | null {
  const requestUrl = new URL(request.url);
  const host =
    sanitizeHostAuthority(request.headers.get('x-forwarded-host')) ??
    sanitizeHostAuthority(request.headers.get('host')) ??
    requestUrl.host;
  const protocol =
    sanitizeForwardedProtocol(request.headers.get('x-forwarded-proto')) ??
    requestUrl.protocol.replace(/:$/, '');
  try {
    return new URL(`${protocol}://${bracketBareIpv6(host)}`).origin;
  } catch {
    return null;
  }
}

function resolveDelegatedLegacyFrontendOrigin(request: Request): string | null {
  const requestedOrigin = new URL(request.url).searchParams.get(
    MOBILE_FRONTEND_ORIGIN_PARAM,
  );
  if (requestedOrigin !== LEGACY_MOBILE_FRONTEND_ORIGIN) return null;

  const backendBase = resolveBackendApiBase();
  if (
    backendBase === LOCAL_BACKEND_API_BASE ||
    backendApiCookieDomain() !== '.unstoppable.ai'
  ) {
    return null;
  }

  return resolveRequestPublicOrigin(request) === new URL(backendBase).origin
    ? LEGACY_MOBILE_FRONTEND_ORIGIN
    : null;
}

function resolveMobileFrontendOrigin(request: Request): string | null {
  return resolveMobileAllowedOrigin(resolveRequestPublicOrigin(request) ?? '');
}

function resolveLegacyMobileBackendHandoff(request: Request): URL | null {
  if (resolveRequestPublicOrigin(request) !== LEGACY_MOBILE_FRONTEND_ORIGIN) {
    return null;
  }
  const backendBase = resolveBackendApiBase();
  if (
    backendBase === LOCAL_BACKEND_API_BASE ||
    backendApiCookieDomain() !== '.unstoppable.ai'
  ) {
    return null;
  }

  const target = new URL(`${backendBase}/mobile/oauth-start`);
  target.search = new URL(request.url).search;
  target.searchParams.set(
    MOBILE_FRONTEND_ORIGIN_PARAM,
    LEGACY_MOBILE_FRONTEND_ORIGIN,
  );
  return target;
}

function mobileOAuthCallbackUrl(
  request: Request,
  frontendOrigin: string,
  route: 'oauth-complete' | 'oauth-error',
  params: URLSearchParams,
): string {
  if (resolveDelegatedLegacyFrontendOrigin(request)) {
    params.set(MOBILE_FRONTEND_ORIGIN_PARAM, LEGACY_MOBILE_FRONTEND_ORIGIN);
    return `${resolveBackendApiBase()}/mobile/${route}?${params.toString()}`;
  }
  return new URL(
    `/api/mobile/${route}?${params.toString()}`,
    frontendOrigin,
  ).toString();
}

function isAllowedMobileErrorCallback(errorCallback: URL): boolean {
  if (
    resolveMobileAllowedOrigin(errorCallback.origin) === errorCallback.origin &&
    errorCallback.pathname === MOBILE_OAUTH_ERROR_PATH
  ) {
    return true;
  }

  if (
    errorCallback.searchParams.get(MOBILE_FRONTEND_ORIGIN_PARAM) !==
    LEGACY_MOBILE_FRONTEND_ORIGIN
  ) {
    return false;
  }
  const backendBase = resolveBackendApiBase();
  if (
    backendBase === LOCAL_BACKEND_API_BASE ||
    backendApiCookieDomain() !== '.unstoppable.ai'
  ) {
    return false;
  }
  return (
    errorCallback.origin === new URL(backendBase).origin &&
    errorCallback.pathname ===
      `${new URL(backendBase).pathname.replace(/\/+$/, '')}/mobile/oauth-error`
  );
}

function encryptionKey(): Buffer {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    throw new Error('BETTER_AUTH_SECRET is required for mobile OAuth exchange');
  }
  return createHash('sha256')
    .update(secret)
    .update(MOBILE_OAUTH_ENCRYPTION_INFO)
    .digest();
}

function encryptSessionToken(token: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const ciphertext = Buffer.concat([
    cipher.update(token, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${ciphertext.toString('base64url')}`;
}

function decryptSessionToken(value: string): string {
  const parts = value.split('.');
  if (parts.length !== 3) {
    invalidCode();
  }

  const [ivValue, tagValue, ciphertextValue] = parts;
  // Resolve the key outside the try: a missing/misconfigured BETTER_AUTH_SECRET
  // must surface as a real 500, not be swallowed by the catch below and
  // misreported as an ordinary expired/replayed code.
  const key = encryptionKey();
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(ivValue, 'base64url'),
    );
    decipher.setAuthTag(Buffer.from(tagValue, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertextValue, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    invalidCode();
  }
}

function generateCode(): string {
  return randomBytes(MOBILE_OAUTH_CODE_BYTES).toString('base64url');
}

function deriveCodeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function verifierMatchesChallenge(
  verifier: string,
  challenge: string,
): boolean {
  const derived = Buffer.from(deriveCodeChallenge(verifier));
  const stored = Buffer.from(challenge);
  return derived.length === stored.length && timingSafeEqual(derived, stored);
}

/**
 * Issues a 2FA proof bound to the freshly minted bearer session token so that
 * mobile bearer requests can satisfy the shared two-factor gate, which
 * otherwise reads the proof only from cookies. Only 2FA-enabled users need it;
 * the completion flow already proved 2FA for this session before the token was
 * stored, so the presence of a stored token is the 2FA-satisfied evidence.
 */
async function mintMobileTwoFactorProof(
  userId: number | null,
  token: string,
): Promise<string | undefined> {
  if (typeof userId !== 'number') {
    return undefined;
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { twoFactorEnabled: true },
  });
  if (!user?.twoFactorEnabled) {
    return undefined;
  }

  return createTwoFactorCookieValue({
    userId,
    sessionToken: token,
    trusted: false,
  });
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

// Provider OAuth error codes are short slugs (e.g. `access_denied`). Anything
// outside that shape is collapsed to a generic code so no unexpected value is
// reflected into the app deep link.
function sanitizeProviderError(value: string | null): string {
  return value && /^[a-z0-9_]{1,64}$/i.test(value) ? value : 'provider_error';
}

export async function resolveMobileProviderErrorCallback(
  requestUrl: URL,
): Promise<URL | null> {
  if (requestUrl.pathname !== UD_GENERIC_OAUTH_CALLBACK_PATH) {
    return null;
  }

  const state = requestUrl.searchParams.get('state');
  if (!state) {
    return null;
  }

  try {
    const transaction = await prisma.verification.findFirst({
      where: {
        identifier: oauthStateVerificationIdentifier(state),
        expiresAt: { gt: new Date() },
      },
      select: { value: true },
    });
    if (!transaction) {
      return null;
    }

    const stored: unknown = JSON.parse(transaction.value);
    if (
      !isRecord(stored) ||
      stored.oauthState !== state ||
      typeof stored.expiresAt !== 'number' ||
      stored.expiresAt <= Date.now() ||
      typeof stored.errorURL !== 'string'
    ) {
      return null;
    }

    const errorCallback = new URL(stored.errorURL, requestUrl.origin);
    if (
      !isAllowedMobileErrorCallback(errorCallback) ||
      !errorCallback.searchParams.has('flow') ||
      !errorCallback.searchParams.has('redirect')
    ) {
      return null;
    }

    errorCallback.searchParams.set(
      'error',
      sanitizeProviderError(requestUrl.searchParams.get('error')),
    );
    return errorCallback;
  } catch {
    return null;
  }
}

/**
 * Starts a social OAuth flow from inside the mobile in-app browser session.
 *
 * Better Auth sets a CSRF `state` cookie when a social sign-in is initiated and
 * requires it back on the provider callback. If the native app makes the
 * initiating POST itself, that cookie lands in the app's HTTP jar, not the
 * browser that completes the flow. By initiating here and 302-ing the browser
 * to the provider, the state cookie is set in the same browser session that
 * handles the callback.
 *
 * The caller must pass a PKCE `code_challenge` query param: the base64url
 * SHA-256 (S256) of an app-held `code_verifier`. It is stored with the flow and
 * later required by `exchangeMobileOAuthCode`, binding the one-time exchange
 * code to the app that started the flow (RFC 8252 §8.1).
 *
 * A server-issued browser nonce is also set here as an httpOnly, SameSite=Lax
 * cookie (hash stored with the flow) and required back at
 * `resolveMobileOAuthComplete`, binding completion to this browser session so a
 * CSRFed logged-in browser cannot complete an attacker-initiated flow. The
 * cookie is named per flow (`mobileOAuthNonceCookieName`) so starting a second
 * attempt cannot overwrite the nonce of one still in flight.
 *
 * Play-distributed Android releases use a claimed HTTPS App Link, binding the
 * redirect to the Play-signed app. Platforms/builds that still use the custom
 * URI scheme retain RFC 8252 §8.1's same-scheme app limitation; PKCE prevents
 * an interceptor from redeeming another app's code, but does not authenticate
 * an app that initiates its own flow.
 */
export async function resolveMobileOAuthStart(
  request: Request,
): Promise<Response> {
  const redirectPolicy = resolveMobileRedirectPolicy(request);
  if (!redirectPolicy) {
    return new Response('Unknown brand', { status: 404 });
  }
  const params = new URL(request.url).searchParams;
  const provider = params.get('provider');
  const redirect = params.get('redirect') ?? '';
  const redirectUrl = parseAllowedRedirect(redirect, redirectPolicy);
  const codeChallenge = params.get('code_challenge');
  if (
    !isSupportedProvider(provider) ||
    !redirectUrl ||
    !codeChallenge ||
    !PKCE_CHALLENGE_PATTERN.test(codeChallenge)
  ) {
    return new Response('Invalid request', { status: 400 });
  }
  if (isUnconfiguredSocialProvider(provider)) {
    return new Response('provider_unavailable', { status: 400 });
  }
  const frontendOrigin =
    resolveDelegatedLegacyFrontendOrigin(request) ??
    resolveMobileFrontendOrigin(request);
  if (!frontendOrigin) {
    return new Response('Invalid request origin', { status: 400 });
  }

  const backendHandoff = resolveLegacyMobileBackendHandoff(request);
  if (backendHandoff) {
    return new Response(null, {
      status: 307,
      headers: {
        'Cache-Control': 'no-store',
        Location: backendHandoff.toString(),
      },
    });
  }

  if (provider === UD_PROVIDER_ID) {
    if (!isUdMobileSignInOffered()) {
      return deepLinkResponse(
        appendDeepLinkResult(
          redirectUrl.toString(),
          'error',
          'provider_unavailable',
          redirectPolicy,
        ),
      );
    }
  }

  // Opportunistic reaper: delete flow rows past their TTL — including any that
  // stored an encrypted session token but were never redeemed — so the table
  // cannot grow without bound and stale ciphertext does not linger. Bounded and
  // indexed on `expires_at`; a failure here must not block a new sign-in.
  try {
    await prisma.mobileOAuthCode.deleteMany({
      where: { expiresAt: { lt: new Date() } },
    });
  } catch {
    // Best-effort cleanup only; continue starting the flow.
  }

  const startCode = generateCode();
  const browserNonce = generateCode();
  await prisma.mobileOAuthCode.create({
    data: {
      startCodeHash: hashApiKey(startCode),
      redirectUri: redirectUrl.toString(),
      codeChallenge,
      browserNonceHash: hashApiKey(browserNonce),
      expiresAt: new Date(Date.now() + MOBILE_OAUTH_BROWSER_LEG_TTL_MS),
    },
  });

  const callbackParams = new URLSearchParams({
    flow: startCode,
    redirect: redirectUrl.toString(),
  });
  const callbackURL = mobileOAuthCallbackUrl(
    request,
    frontendOrigin,
    'oauth-complete',
    callbackParams,
  );
  // `flow` rides along so the cancel path can clear this attempt's nonce cookie
  // and report an outcome. Same exposure as `callbackURL` above, which already
  // carries the start code in the clear.
  const errorParams = new URLSearchParams({
    flow: startCode,
    redirect: redirectUrl.toString(),
  });
  const errorCallbackURL = mobileOAuthCallbackUrl(
    request,
    frontendOrigin,
    'oauth-error',
    errorParams,
  );

  let res: Response;
  try {
    // UD's generic OAuth provider is a Better Auth social provider since 1.7,
    // so every provider shares the same browser cookies and mobile contract.
    res = await auth.api.signInSocial({
      body: { provider, callbackURL, errorCallbackURL },
      headers: buildCleanAuthHeaders(request),
      asResponse: true,
    });
  } catch (error) {
    logger.error('mobile_oauth.start_failed', {
      provider,
      ...safeErrorMeta(error),
    });
    return new Response('Failed to start sign-in', { status: 502 });
  }

  const data: unknown = await res.json().catch(() => null);
  const target =
    data && typeof data === 'object' && 'url' in data ? data.url : null;
  if (typeof target !== 'string' || !isHttpsUrl(target)) {
    return new Response('Failed to start sign-in', { status: 502 });
  }

  const headers = new Headers({
    'Cache-Control': 'no-store',
    Location: target,
  });
  forwardSetCookies(res.headers, headers);
  headers.append(
    'Set-Cookie',
    buildNonceCookie(
      request,
      mobileOAuthNonceCookieName(startCode),
      browserNonce,
    ),
  );
  return new Response(null, { status: 302, headers });
}

interface MintedExchangeCode {
  code: string;
  hash: string;
  sessionTokenCiphertext: string;
  expiresAt: Date;
}

// Shared by createMobileExchangeCode and resolveMobileOAuthComplete: generates
// the single-use exchange code, its lookup hash, the encrypted session token,
// and its expiry — the exact fields exchangeMobileOAuthCode later reads back.
// `now` is always the caller's already-computed timestamp (never a fresh
// `Date()` here) so completedAt/expiresAt stay derived from one instant.
function mintExchangeCode(sessionToken: string, now: Date): MintedExchangeCode {
  const code = generateCode();
  return {
    code,
    hash: hashApiKey(code),
    sessionTokenCiphertext: encryptSessionToken(sessionToken),
    expiresAt: new Date(now.getTime() + MOBILE_OAUTH_CODE_TTL_MS),
  };
}

/**
 * Mints a single-use exchange code and persists a fresh, already-completed
 * `mobileOAuthCode` row that `exchangeMobileOAuthCode` can redeem — the same
 * encryption, `hashApiKey(code)` keying, and row shape the browser-redirect
 * flow (`resolveMobileOAuthComplete`) produces, for callers with no separate
 * browser "start" leg (e.g. a native id-token sign-in that verifies the user
 * in one shot).
 *
 * `startCodeHash` and `redirectUri` are NOT NULL/unique columns on the shared
 * table but describe the browser flow only; nothing looks this row up by
 * either, so `startCodeHash` gets a random, never-distributed value purely to
 * satisfy the unique constraint and `redirectUri` is left empty.
 *
 * `userId` is required and always persisted on the row (matching every other
 * write path in this file) so `exchangeMobileOAuthCode`'s
 * `mintMobileTwoFactorProof` can re-derive a fresh two-factor proof from live
 * user state at exchange time when the account turns out to have 2FA
 * enabled. Callers must run their own two-factor gate before minting a code
 * this way — a 2FA-enabled account that has not cleared the gate should get
 * `createMobileTwoFactorChallenge` instead.
 */
export async function createMobileExchangeCode(input: {
  codeChallenge: string;
  sessionToken: string;
  userId: number;
}): Promise<string> {
  const now = new Date();
  const minted = mintExchangeCode(input.sessionToken, now);
  await prisma.mobileOAuthCode.create({
    data: {
      startCodeHash: hashApiKey(generateCode()),
      redirectUri: '',
      codeChallenge: input.codeChallenge,
      exchangeCodeHash: minted.hash,
      sessionTokenCiphertext: minted.sessionTokenCiphertext,
      completedAt: now,
      expiresAt: minted.expiresAt,
      userId: input.userId,
    },
  });
  return minted.code;
}

/**
 * Completes the browser-side OAuth callback by issuing a short-lived,
 * single-use code to the native app. The reusable Better Auth bearer token is
 * returned only from `exchangeMobileOAuthCode`, never in the deep-link URL.
 *
 * Requires the browser-nonce cookie set at `resolveMobileOAuthStart` to match
 * the flow's stored hash before reading the session, so only the browser that
 * started the flow can complete it.
 */
export async function resolveMobileOAuthComplete(
  request: Request,
): Promise<Response> {
  const redirectPolicy = resolveMobileRedirectPolicy(request);
  if (!redirectPolicy) {
    return new Response('Unknown brand', { status: 404 });
  }
  const params = new URL(request.url).searchParams;
  const redirect = params.get('redirect') ?? '';
  const redirectUrl = parseAllowedRedirect(redirect, redirectPolicy);
  const startCode = params.get('flow');
  if (!redirectUrl || !startCode) {
    return new Response('Invalid redirect target', { status: 400 });
  }

  // Every rejection below answers with the same opaque `invalid_flow`; only the
  // log distinguishes them.
  const invalidFlowResponse = (): Response =>
    deepLinkResponse(
      appendDeepLinkResult(
        redirectUrl.toString(),
        'error',
        'invalid_flow',
        redirectPolicy,
      ),
    );

  const startCodeHash = hashApiKey(startCode);
  const flow = await prisma.mobileOAuthCode.findUnique({
    where: { startCodeHash },
  });
  const now = new Date();
  if (!flow) {
    logCompleteOutcome('flow_not_found');
    return invalidFlowResponse();
  }
  if (flow.redirectUri !== redirectUrl.toString()) {
    logCompleteOutcome('redirect_mismatch', flow.createdAt);
    return invalidFlowResponse();
  }
  if (flow.completedAt) {
    logCompleteOutcome('flow_already_completed', flow.createdAt);
    return invalidFlowResponse();
  }
  if (flow.expiresAt <= now) {
    logCompleteOutcome('flow_expired', flow.createdAt);
    return invalidFlowResponse();
  }

  // Bind completion to the browser that started the flow. Without the matching
  // nonce cookie this is a request that never ran oauth-start in this browser
  // (e.g. a CSRFed logged-in victim), so it must not read the session or mint an
  // exchange code. Checked before any session work and without consuming the
  // flow, so a stray request cannot burn a legitimate in-flight flow.
  const browserNonce = readBrowserNonce(request, startCode);
  if (!browserNonce) {
    logCompleteOutcome('nonce_missing', flow.createdAt);
    return invalidFlowResponse();
  }
  // The null-hash branch shares this outcome deliberately: `browserNonceHash` is
  // nullable only because the column was added after the table, and
  // `resolveMobileOAuthStart` always sets it — so no row reachable from here can
  // have a null. Splitting it would add an outcome that can never be observed.
  if (
    !flow.browserNonceHash ||
    !browserNonceMatches(browserNonce, flow.browserNonceHash)
  ) {
    logCompleteOutcome('nonce_mismatch', flow.createdAt);
    return invalidFlowResponse();
  }

  const user = await getFreshSessionUser(request, { disableCookieCache: true });
  if (!user) {
    const burned = await prisma.mobileOAuthCode.updateMany({
      where: { id: flow.id, completedAt: null },
      data: { completedAt: now },
    });
    // Zero rows means a concurrent request already completed this flow, so
    // `no_session` would misreport why nothing was burned.
    logCompleteOutcome(
      burned.count === 1 ? 'no_session' : 'completion_race',
      flow.createdAt,
    );
    return deepLinkResponse(
      appendDeepLinkResult(
        redirectUrl.toString(),
        'error',
        'no_session',
        redirectPolicy,
      ),
    );
  }

  // Run the two-factor gate for every user, regardless of account status.
  // hasSatisfiedTwoFactorGate already passes users without 2FA, so this only
  // blocks 2FA-enabled accounts that have not cleared the second factor. Gating
  // on `status === 'ACTIVE'` let a PENDING/INACTIVE 2FA-enabled user mint a
  // bearer token — and, at exchange, a session-bound 2FA proof — with no
  // second-factor challenge.
  if (!hasSatisfiedTwoFactorGate({ requestOrHeaders: request, user })) {
    return issueMobileTwoFactorChallenge({
      request,
      redirectUrl,
      redirectPolicy,
      flowId: flow.id,
      startCode,
      flowCreatedAt: flow.createdAt,
      userId: user.id,
      now,
    });
  }

  const session = await auth.api.getSession({
    headers: request.headers,
    query: { disableCookieCache: true },
  });
  const token = session?.session.token;
  if (!token) {
    const burned = await prisma.mobileOAuthCode.updateMany({
      where: { id: flow.id, completedAt: null },
      data: { completedAt: now, userId: user.id },
    });
    logCompleteOutcome(
      burned.count === 1 ? 'no_session' : 'completion_race',
      flow.createdAt,
    );
    return deepLinkResponse(
      appendDeepLinkResult(
        redirectUrl.toString(),
        'error',
        'no_session',
        redirectPolicy,
      ),
    );
  }

  const minted = mintExchangeCode(token, now);
  const completed = await prisma.mobileOAuthCode.updateMany({
    where: {
      id: flow.id,
      completedAt: null,
      expiresAt: { gt: now },
    },
    data: {
      exchangeCodeHash: minted.hash,
      sessionTokenCiphertext: minted.sessionTokenCiphertext,
      completedAt: now,
      expiresAt: minted.expiresAt,
      userId: user.id,
    },
  });
  if (completed.count !== 1) {
    logCompleteOutcome('completion_race', flow.createdAt);
    return invalidFlowResponse();
  }

  logCompleteOutcome('completed', flow.createdAt);
  return deepLinkResponse(
    appendDeepLinkResult(
      redirectUrl.toString(),
      'code',
      minted.code,
      redirectPolicy,
    ),
    clearNonceCookies(request, startCode),
  );
}

interface MintedTwoFactorChallenge {
  challenge: string;
  hash: string;
  sessionTokenCiphertext: string;
  expiresAt: Date;
}

// Shared by createMobileTwoFactorChallenge and issueMobileTwoFactorChallenge:
// generates the single-use 2FA challenge, its lookup hash, the encrypted
// session token, and its expiry — the exact fields verifyMobileTwoFactor later
// reads back. `now` is always the caller's already-computed timestamp, the
// same convention mintExchangeCode uses.
function mintTwoFactorChallenge(
  sessionToken: string,
  now: Date,
): MintedTwoFactorChallenge {
  const challenge = generateCode();
  return {
    challenge,
    hash: hashApiKey(challenge),
    sessionTokenCiphertext: encryptSessionToken(sessionToken),
    expiresAt: new Date(
      now.getTime() + MOBILE_OAUTH_TWO_FACTOR_CHALLENGE_TTL_MS,
    ),
  };
}

/**
 * Mints a single-use two-factor challenge and persists a fresh,
 * already-completed `mobileOAuthCode` row that `verifyMobileTwoFactor` can
 * redeem — the same encryption, `hashApiKey(challenge)` keying, and row shape
 * `issueMobileTwoFactorChallenge` produces for the browser-redirect flow, for
 * callers with no separate browser "start" leg (e.g. a native id-token
 * sign-in whose account requires 2FA). Mirrors `createMobileExchangeCode`'s
 * insert-only row shape: a random unused `startCodeHash` and empty
 * `redirectUri`.
 *
 * `userId` is required: `verifyMobileTwoFactor` only promotes a challenge row
 * that carries a numeric `userId`, so an ownerless row could never be
 * verified.
 */
export async function createMobileTwoFactorChallenge(input: {
  codeChallenge: string;
  sessionToken: string;
  userId: number;
}): Promise<string> {
  const now = new Date();
  const minted = mintTwoFactorChallenge(input.sessionToken, now);
  await prisma.mobileOAuthCode.create({
    data: {
      startCodeHash: hashApiKey(generateCode()),
      redirectUri: '',
      codeChallenge: input.codeChallenge,
      challengeCodeHash: minted.hash,
      sessionTokenCiphertext: minted.sessionTokenCiphertext,
      completedAt: now,
      expiresAt: minted.expiresAt,
      userId: input.userId,
    },
  });
  return minted.challenge;
}

/**
 * Issues a single-use two-factor challenge for a 2FA-enabled account whose OAuth
 * completion has not satisfied the gate. Rather than only burning the flow, the
 * already-minted Better Auth session token is stashed (encrypted) behind a
 * challenge so the Flutter client can submit a TOTP/backup code to
 * `verifyMobileTwoFactor`, which promotes this row to a normal exchange code.
 * `completedAt` still burns the start code (single-use, as before) and satisfies
 * the exchange's `completedAt` requirement; the verify step re-gates the row on
 * `challengeCodeHash` + `exchangeCodeHash == null`.
 */
async function issueMobileTwoFactorChallenge(input: {
  request: Request;
  redirectUrl: URL;
  redirectPolicy: MobileRedirectPolicy;
  flowId: number;
  startCode: string;
  flowCreatedAt: Date;
  userId: number;
  now: Date;
}): Promise<Response> {
  const {
    request,
    redirectUrl,
    redirectPolicy,
    flowId,
    startCode,
    flowCreatedAt,
    userId,
    now,
  } = input;
  const session = await auth.api.getSession({
    headers: request.headers,
    query: { disableCookieCache: true },
  });
  const token = session?.session.token;
  if (!token) {
    const burned = await prisma.mobileOAuthCode.updateMany({
      where: { id: flowId, completedAt: null },
      data: { completedAt: now, userId },
    });
    logCompleteOutcome(
      burned.count === 1 ? 'no_session' : 'completion_race',
      flowCreatedAt,
    );
    return deepLinkResponse(
      appendDeepLinkResult(
        redirectUrl.toString(),
        'error',
        'no_session',
        redirectPolicy,
      ),
    );
  }

  const minted = mintTwoFactorChallenge(token, now);
  const issued = await prisma.mobileOAuthCode.updateMany({
    where: { id: flowId, completedAt: null, expiresAt: { gt: now } },
    data: {
      challengeCodeHash: minted.hash,
      sessionTokenCiphertext: minted.sessionTokenCiphertext,
      completedAt: now,
      expiresAt: minted.expiresAt,
      userId,
    },
  });
  if (issued.count !== 1) {
    logCompleteOutcome('completion_race', flowCreatedAt);
    return deepLinkResponse(
      appendDeepLinkResult(
        redirectUrl.toString(),
        'error',
        'invalid_flow',
        redirectPolicy,
      ),
    );
  }

  logCompleteOutcome('two_factor_required', flowCreatedAt);
  return deepLinkResponse(
    appendDeepLinkResults(
      redirectUrl.toString(),
      [
        ['error', 'two_factor_required'],
        ['challenge', minted.challenge],
      ],
      redirectPolicy,
    ),
    clearNonceCookies(request, startCode),
  );
}

/**
 * Translates a Better Auth provider error/cancellation into the app deep link.
 * Better Auth redirects here (the flow's `errorCallbackURL`) with `?error=...`
 * when the OAuth callback fails, so the native app receives the outcome through
 * its validated app callback instead of a stranded web error page.
 *
 * This is the most common abandonment path — a user backing out at the provider
 * consent screen — so it also clears the attempt's nonce cookie and reports an
 * outcome. Without that, the dominant source of both cookie accumulation and
 * "starts that never came back" would be the one path leaving no trace.
 *
 * The flow is not burned here: no session was established, nothing was minted,
 * and the row expires with the browser leg. `flow` is deliberately not validated
 * (no lookup), which is what keeps this synchronous — so the cleanup is confined
 * to the cookie whose name is *derived from that same `flow`*. Clearing that is
 * harmless: the caller has to name the cookie it wants cleared, and the worst
 * case is clearing one in its own browser.
 *
 * It must NOT clear the shared legacy name. `redirect` only has to be the public
 * app scheme, so any cross-origin top-level navigation reaches this handler, and
 * `SameSite=Lax` governs cookie *sending*, not `Set-Cookie` on a first-party
 * navigation. Clearing a name not derived from `flow` would therefore let a
 * crafted link kill an unrelated in-flight sign-in in a victim's browser. The
 * legacy name is only cleared from `resolveMobileOAuthComplete`, where the flow
 * row was fetched and its nonce verified first.
 */
export function resolveMobileOAuthError(request: Request): Response {
  const redirectPolicy = resolveMobileRedirectPolicy(request);
  if (!redirectPolicy) {
    return new Response('Unknown brand', { status: 404 });
  }
  const params = new URL(request.url).searchParams;
  const redirect = params.get('redirect') ?? '';
  const redirectUrl = parseAllowedRedirect(redirect, redirectPolicy);
  if (!redirectUrl) {
    return new Response('Invalid redirect target', { status: 400 });
  }

  const providerError = sanitizeProviderError(params.get('error'));
  // Older flows were started before `errorCallbackURL` carried the flow, so they
  // produce no cleanup and no outcome line at all, and expire on their own.
  // Self-resolving once the rollout window passes.
  const startCode = params.get('flow');
  if (startCode) {
    logCompleteOutcome('provider_error', undefined, providerError);
  }

  return deepLinkResponse(
    appendDeepLinkResult(
      redirectUrl.toString(),
      'error',
      providerError,
      redirectPolicy,
    ),
    startCode
      ? [clearNonceCookie(request, mobileOAuthNonceCookieName(startCode))]
      : [],
  );
}

/**
 * Redeems the one-time exchange code for the Better Auth bearer token. Requires
 * the PKCE `codeVerifier` whose S256 hash matches the `code_challenge` supplied
 * at `resolveMobileOAuthStart`; a code intercepted from the `canopy://` deep
 * link is useless without the app-held verifier. A wrong or absent verifier is
 * rejected without consuming the code.
 *
 * For 2FA-enabled users it also returns a `twoFactorProof` bound to the bearer
 * token; the client sends it back via the `x-two-factor-verified` header so
 * bearer requests satisfy the shared two-factor gate.
 *
 * `presentedAuthorization` is the `Authorization` header the app sent with the
 * exchange. When it is a guest bearer, the guest is merged into the account
 * that just signed in. See {@link mergePresentedGuest}.
 */
export async function exchangeMobileOAuthCode(input: {
  code: string;
  codeVerifier: string;
  presentedAuthorization?: string | null;
}): Promise<{ token: string; twoFactorProof?: string }> {
  const code = input.code.trim();
  const codeVerifier = input.codeVerifier.trim();
  if (!code || !PKCE_VERIFIER_PATTERN.test(codeVerifier)) {
    invalidCode();
  }

  const now = new Date();
  const row = await prisma.mobileOAuthCode.findUnique({
    where: { exchangeCodeHash: hashApiKey(code) },
  });
  // Verify PKCE before consuming so an intercepted code that arrives without
  // the matching verifier is rejected without burning the legitimate app's
  // one-time code.
  if (
    !row ||
    row.consumedAt ||
    row.expiresAt <= now ||
    !row.completedAt ||
    !row.sessionTokenCiphertext ||
    !row.codeChallenge ||
    !verifierMatchesChallenge(codeVerifier, row.codeChallenge)
  ) {
    invalidCode();
  }

  const consumed = await prisma.mobileOAuthCode.updateMany({
    where: {
      id: row.id,
      consumedAt: null,
      expiresAt: { gt: now },
    },
    // Clear the ciphertext on consume so a redeemed row no longer retains a
    // decryptable session token at rest. The decrypt below uses the in-memory
    // value read before this update, so nulling the column is safe here.
    data: { consumedAt: now, sessionTokenCiphertext: null },
  });
  if (consumed.count !== 1) {
    invalidCode();
  }

  const token = decryptSessionToken(row.sessionTokenCiphertext);
  if (token.startsWith('2fa-cookie:')) invalidCode();
  const session = await auth.api.getSession({
    headers: new Headers({ authorization: `Bearer ${token}` }),
    query: { disableCookieCache: true },
  });
  if (
    !session ||
    Number(session.user.id) !== row.userId ||
    session.user.isAnonymous ||
    session.user.isServiceAccount
  )
    invalidCode();
  await mergePresentedGuest(input.presentedAuthorization, row.userId);
  const twoFactorProof = await mintMobileTwoFactorProof(row.userId, token);
  return twoFactorProof ? { token, twoFactorProof } : { token };
}

/**
 * Merges a mobile guest into the account it signed in to (CAN-2872). Every
 * mobile sign-in (the browser OAuth leg, native Apple, and the 2FA challenge)
 * ends in the code exchange, and the exchange is the only one of those requests
 * that carries the app's guest bearer: the browser leg runs in the system
 * browser, and native Apple builds clean headers. So the anonymous plugin's
 * `onLinkAccount` never sees a mobile guest, and the merge happens here instead.
 *
 * Runs after the code is consumed, and fail-open like the browser's link hook,
 * which owns the transaction and logging: a merge that did not happen costs the
 * guest their throwaway work, while failing the exchange would cost them the
 * sign-in. A real (non-guest) or dead bearer is ignored.
 */
async function mergePresentedGuest(
  presentedAuthorization: string | null | undefined,
  realUserId: number | null,
): Promise<void> {
  if (!presentedAuthorization || realUserId === null) {
    return;
  }
  let guestUserId: string;
  try {
    const presented = await auth.api.getSession({
      headers: new Headers({ authorization: presentedAuthorization }),
      query: { disableCookieCache: true },
    });
    if (presented?.user.isAnonymous !== true) {
      return;
    }
    guestUserId = presented.user.id;
    // A guest can drive the OAuth legs itself, so the code's owner may be a
    // guest too. Only a real account receives a guest.
    const target = await prisma.user.findUnique({
      where: { id: realUserId },
      select: { isAnonymous: true },
    });
    if (target?.isAnonymous !== false) {
      return;
    }
  } catch (error) {
    logger.error(GUEST_LINK_MERGE_FAILED_EVENT, {
      reason: 'guest-session-lookup-threw',
      error,
      realUserId,
    });
    return;
  }
  await handleAnonymousAccountLink({
    anonymousUserId: guestUserId,
    newUserId: String(realUserId),
  });
}

export interface MobileTwoFactorVerifyResult {
  code: string;
}

// Verifies a TOTP or backup code for the challenge's user via Better Auth,
// replaying the stashed full session token as a bearer so Better Auth resolves
// the user without the temporary two-factor cookie (which bearer clients never
// receive). Returns false for an invalid code or an unusable session; a bad
// session surfaces as a non-ok response (asResponse), not a throw.
async function verifyTwoFactorForBearer(
  token: string,
  code: string,
  userAgent?: string,
): Promise<boolean> {
  const headers = new Headers();
  headers.set('authorization', `Bearer ${token}`);
  if (userAgent) {
    headers.set('user-agent', userAgent);
  }
  const body = {
    code,
    trustDevice: false,
  };
  const totpResponse = await auth.api.verifyTOTP({
    body,
    headers,
    asResponse: true,
  });
  if (totpResponse.ok) {
    return true;
  }
  const backupResponse = await auth.api.verifyBackupCode({
    body,
    headers,
    asResponse: true,
  });
  return backupResponse.ok;
}

/**
 * Redeems a two-factor challenge issued by `resolveMobileOAuthComplete` for a
 * 2FA-enabled user. Verifies the submitted TOTP/backup code server-side against
 * the stashed session (no temporary 2FA cookie required) and, on success,
 * promotes the row to a fresh single-use exchange code the client feeds into
 * `exchangeMobileOAuthCode`. The PKCE verifier is required here too, so a
 * co-installed app that intercepted the challenge deep link cannot even attempt
 * codes. Attempts are rate-limited per challenge (never per IP: mobile clients
 * share carrier-grade NAT egress).
 */
export async function verifyMobileTwoFactor(input: {
  challenge: string;
  code: string;
  codeVerifier: string;
  userAgent?: string;
}): Promise<MobileTwoFactorVerifyResult> {
  const challenge = input.challenge.trim();
  const code = input.code.trim();
  const codeVerifier = input.codeVerifier.trim();
  if (!challenge || !code || !PKCE_VERIFIER_PATTERN.test(codeVerifier)) {
    invalidCode();
  }

  const challengeCodeHash = hashApiKey(challenge);
  const now = new Date();
  const row = await prisma.mobileOAuthCode.findUnique({
    where: { challengeCodeHash },
  });
  // Reject before touching Better Auth if the challenge is unknown, already
  // promoted/consumed, expired, or its PKCE verifier does not match the flow.
  if (
    !row ||
    row.exchangeCodeHash ||
    row.consumedAt ||
    row.expiresAt <= now ||
    !row.sessionTokenCiphertext ||
    !row.codeChallenge ||
    typeof row.userId !== 'number' ||
    !verifierMatchesChallenge(codeVerifier, row.codeChallenge)
  ) {
    invalidCode();
  }

  const limited = consumeTwoFactorRateLimitForKey(
    `mobile-2fa:${challengeCodeHash}`,
  );
  if (limited) {
    throw new MobileOAuthServiceError(429, 'Too many attempts', {
      retryAfterSeconds: limited.retryAfterSeconds,
    });
  }

  try {
    await requireRequestBudget(`mobile-2fa:${challengeCodeHash}`, 5, 600_000);
  } catch {
    throw new MobileOAuthServiceError(429, 'Too many attempts', {
      retryAfterSeconds: 600,
    });
  }
  let orphanToken: string | undefined;
  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`mobile-2fa:${challengeCodeHash}`}, 0))`;
        const current = await tx.mobileOAuthCode.findUnique({
          where: { id: row.id },
        });
        if (
          !current ||
          current.exchangeCodeHash ||
          current.consumedAt ||
          current.expiresAt <= new Date() ||
          !current.sessionTokenCiphertext
        )
          invalidCode();
        let token = decryptSessionToken(current.sessionTokenCiphertext);
        if (token.startsWith('2fa-cookie:')) {
          const saved = z
            .object({
              name: z.string(),
              value: z.string(),
              identifier: z.string(),
            })
            .parse(JSON.parse(token.slice('2fa-cookie:'.length)));
          const context = await auth.$context;
          if (
            saved.name !== context.createAuthCookie('two_factor').name ||
            readSignedAuthCookie(saved.value, context.secret) !==
              saved.identifier
          )
            invalidCode();
          const proof = await tx.verification.findFirst({
            where: {
              identifier: saved.identifier,
              expiresAt: { gt: new Date() },
              value: String(row.userId),
            },
          });
          if (!proof) invalidCode();
          const headers = new Headers({
            cookie: `${saved.name}=${saved.value}`,
          });
          if (input.userAgent) headers.set('user-agent', input.userAgent);
          let response = await auth.api.verifyTOTP({
            body: { code, trustDevice: false },
            headers,
            asResponse: true,
          });
          if (!response.ok)
            response = await auth.api.verifyBackupCode({
              body: { code, trustDevice: false },
              headers,
              asResponse: true,
            });
          if (!response.ok) invalidCode();
          const issuedCookie = emittedCookie(
            response.headers,
            context.authCookies.sessionToken.name,
          );
          orphanToken = issuedCookie
            ? (readSignedAuthCookie(issuedCookie, context.secret) ?? undefined)
            : undefined;
          const parsed = z
            .object({
              token: z.string().min(1),
              user: z.object({ id: z.coerce.number().int().positive() }),
            })
            .parse(await response.json());
          token = parsed.token;
          orphanToken = token;
          if (parsed.user.id !== row.userId) invalidCode();
        } else {
          const existingSession = await auth.api.getSession({
            headers: new Headers({ authorization: `Bearer ${token}` }),
            query: { disableCookieCache: true },
          });
          if (
            !existingSession ||
            Number(existingSession.user.id) !== row.userId
          )
            invalidCode();
          const valid = await verifyTwoFactorForBearer(
            token,
            code,
            input.userAgent,
          );
          if (!valid) invalidCode();
        }
        const session = await auth.api.getSession({
          headers: new Headers({ authorization: `Bearer ${token}` }),
          query: { disableCookieCache: true },
        });
        if (
          !session ||
          Number(session.user.id) !== row.userId ||
          session.user.isAnonymous ||
          session.user.isServiceAccount
        )
          invalidCode();
        const exchangeCode = generateCode();
        const promoted = await tx.mobileOAuthCode.updateMany({
          where: {
            id: row.id,
            exchangeCodeHash: null,
            consumedAt: null,
            expiresAt: { gt: new Date() },
          },
          data: {
            exchangeCodeHash: hashApiKey(exchangeCode),
            challengeCodeHash: null,
            sessionTokenCiphertext: encryptSessionToken(token),
            expiresAt: new Date(Date.now() + MOBILE_OAUTH_CODE_TTL_MS),
          },
        });
        if (promoted.count !== 1) invalidCode();
        return { code: exchangeCode };
      },
      { timeout: 15_000 },
    );
  } catch (error) {
    if (orphanToken)
      await prisma.session.deleteMany({ where: { token: orphanToken } });
    if (error instanceof APIError && error.statusCode === 429) {
      const retryAfter = Number(new Headers(error.headers).get('Retry-After'));
      throw new MobileOAuthServiceError(429, 'Too many attempts', {
        retryAfterSeconds:
          Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 600,
      });
    }

    throw error;
  }
}

const MOBILE_APPLE_NATIVE_NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

function mobileAppleNativeJsonError(
  status: 400 | 401 | 404 | 429,
  error: string,
  headers: HeadersInit = {},
): Response {
  return Response.json(
    { error },
    {
      status,
      headers: { ...MOBILE_APPLE_NATIVE_NO_STORE_HEADERS, ...headers },
    },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface AppleNativeSignInBody {
  identityToken: string;
  nonce: string;
  codeChallenge: string;
  name?: string;
}

// Upper bounds on the untrusted request body. `identity_token` is a JWT
// (Apple's own tend to run a few hundred bytes, but multi-key chains can grow
// it further) and `nonce` is the caller-generated RAW nonce (the client sends
// Apple its SHA-256 hash and forwards the raw value here — see
// `signInWithAppleNative`), so both get generous but finite ceilings; `name` is
// persisted to `User.name` via Better Auth and only ever needs to hold a
// display name.
const MOBILE_APPLE_NATIVE_MAX_IDENTITY_TOKEN_LENGTH = 4096;
const MOBILE_APPLE_NATIVE_MAX_NONCE_LENGTH = 256;
const MOBILE_APPLE_NATIVE_MAX_NAME_LENGTH = 200;

// Validates and normalizes the mobile client's request body. `code_challenge`
// must be a well-formed S256 PKCE challenge; `name` is optional because Apple
// only ever includes the user's name on the very first authorization for a
// given app, so most requests omit it.
function parseAppleNativeSignInBody(
  value: unknown,
): AppleNativeSignInBody | null {
  if (!isRecord(value)) {
    return null;
  }
  const {
    identity_token: identityToken,
    nonce,
    code_challenge: codeChallenge,
    name,
  } = value;
  if (
    typeof identityToken !== 'string' ||
    !identityToken ||
    identityToken.length > MOBILE_APPLE_NATIVE_MAX_IDENTITY_TOKEN_LENGTH ||
    typeof nonce !== 'string' ||
    !nonce ||
    nonce.length > MOBILE_APPLE_NATIVE_MAX_NONCE_LENGTH ||
    typeof codeChallenge !== 'string' ||
    !PKCE_CHALLENGE_PATTERN.test(codeChallenge) ||
    (name !== undefined &&
      (typeof name !== 'string' ||
        name.length > MOBILE_APPLE_NATIVE_MAX_NAME_LENGTH))
  ) {
    return null;
  }
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  return {
    identityToken,
    nonce,
    codeChallenge,
    name: trimmedName ? trimmedName : undefined,
  };
}

// Verifies the Apple identity token via Better Auth's native sign-in path and
// returns the freshly minted bearer session token, or null on any failure
// (invalid/expired/unverifiable token, nonce mismatch, or any other Better
// Auth error). Every failure collapses to the same null result so the caller
// can respond with a single generic 401 that never echoes internal details.
//
// Nonce binding: Better Auth's Apple provider compares the token's readable
// `nonce` claim to the value passed here with a plain string equality and no
// re-hash (`@better-auth/core` social-providers/apple.ts). The mobile client
// therefore sends Apple `sha256(rawNonce)` (which Apple echoes into the claim
// verbatim) and forwards us the RAW nonce; we hash it here to reconstruct the
// claim value. Because only the hash ever rides inside the identity token, an
// attacker who captures the token cannot recover the raw preimage to replay it
// against this endpoint. (This does not defend a full-request capture that also
// grabs the raw nonce — closing that would require a server-issued single-use
// nonce; see docs/planning/2026-07-14-mobile-siwa/design.md.)
//
// Apple only returns the user's name on the very first authorization; the
// mobile client is expected to capture it then and forward it as `name` on
// this call so it can be attached to the new account. Passing only
// `firstName` (never `lastName`) is deliberate: the Apple provider's
// `getUserInfo` joins `${firstName} ${lastName}`.trim(), so putting the whole
// display name in `firstName` reproduces it exactly without guessing where to
// split a multi-word name.
async function signInWithAppleNative(
  body: AppleNativeSignInBody,
  request: Request,
): Promise<string | null> {
  try {
    // Hash the forwarded raw nonce to match the token's `sha256(rawNonce)`
    // claim (see the nonce-binding note above). Default utf8 encoding matches
    // the client's `sha256(utf8(rawNonce))` hex.
    const nonceHash = createHash('sha256').update(body.nonce).digest('hex');
    const result = await auth.api.signInSocial({
      body: {
        provider: 'apple',
        idToken: {
          token: body.identityToken,
          nonce: nonceHash,
          user: body.name ? { name: { firstName: body.name } } : undefined,
        },
      },
      headers: buildCleanAuthHeaders(request),
      asResponse: false,
    });
    return 'token' in result && typeof result.token === 'string' && result.token
      ? result.token
      : null;
  } catch (error) {
    // Diagnostics only, never secrets: this is the only server-side signal for
    // account-linking refusals, Apple JWKS outages, and audience/bundle-id
    // mismatches, all of which otherwise vanish into the uniform client-facing
    // 401 below. Log only the error's own name/message — never the identity
    // token, session token, request body, headers, or response.
    logger.error('Apple native sign-in failed', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Resolves the iOS-only native "Sign in with Apple" endpoint: the mobile app
 * runs Apple's on-device `ASAuthorizationController` flow and posts the
 * resulting identity token here directly (no browser leg, unlike
 * `resolveMobileOAuthStart`/`resolveMobileOAuthComplete`).
 *
 * Flow: rate limit → validate body → verify the id token with Better Auth
 * (`auth.api.signInSocial`, which checks the JWT signature against Apple's
 * JWKS plus audience) → load the fresh Canopy user for the new bearer session
 * → the shared two-factor gate. A 2FA-enabled account gets a
 * `createMobileTwoFactorChallenge` challenge instead of a code, mirroring the
 * browser flow's `issueMobileTwoFactorChallenge`; otherwise a
 * `createMobileExchangeCode` exchange code is minted directly. The reusable
 * Better Auth bearer token itself is never returned here — only from
 * `exchangeMobileOAuthCode`/`verifyMobileTwoFactor`, exactly like the
 * browser-redirect flow.
 *
 * Every response — success, 2FA-required, and every error — sets
 * `Cache-Control: no-store` and never includes the Apple identity token or the
 * bearer session token.
 */
export async function resolveMobileAppleNative(
  request: Request,
): Promise<Response> {
  // Unset `APPLE_CLIENT_ID` leaves Apple unregistered (CAN-7959): answer
  // before reading the body or spending the caller's rate limit.
  if (!isAppleSignInConfigured()) {
    return mobileAppleNativeJsonError(404, 'Apple sign-in is not available');
  }

  const rateLimit = consumeMobileOAuthRateLimit(request);
  if (rateLimit.limited) {
    return mobileAppleNativeJsonError(429, 'Too many requests', {
      'Retry-After': String(rateLimit.retryAfterSeconds),
    });
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return mobileAppleNativeJsonError(400, 'Request body must be valid JSON');
  }

  const body = parseAppleNativeSignInBody(rawBody);
  if (!body) {
    return mobileAppleNativeJsonError(
      400,
      'Invalid mobile Apple sign-in request',
    );
  }

  // Opportunistic reaper: same best-effort cleanup as resolveMobileOAuthStart.
  // A pure native Sign in with Apple user never runs the browser "start" leg,
  // so without this call here the table would never be reaped for that
  // traffic. Bounded and indexed on `expires_at`; a failure here must not
  // block a sign-in.
  try {
    await prisma.mobileOAuthCode.deleteMany({
      where: { expiresAt: { lt: new Date() } },
    });
  } catch {
    // Best-effort cleanup only; continue with the sign-in.
  }

  const sessionToken = await signInWithAppleNative(body, request);
  if (!sessionToken) {
    return mobileAppleNativeJsonError(
      401,
      'Invalid or unverified Apple identity token',
    );
  }

  const bearerHeaders = new Headers({
    authorization: `Bearer ${sessionToken}`,
  });
  const user = await getFreshSessionUser(bearerHeaders, {
    disableCookieCache: true,
  });
  if (!user) {
    return mobileAppleNativeJsonError(
      401,
      'Invalid or unverified Apple identity token',
    );
  }

  // Gate on the synthetic bearer headers this function just minted, never the
  // raw inbound request: a brand-new native sign-in must not let the caller's
  // own (possibly forged) cookies or `x-two-factor-verified` header decide
  // whether 2FA is enforced for this session. `bearerHeaders` carries only the
  // just-minted bearer token, so an honest client — which never has a 2FA
  // proof for a session that doesn't exist yet — sees identical behavior.
  if (!hasSatisfiedTwoFactorGate({ requestOrHeaders: bearerHeaders, user })) {
    const challenge = await createMobileTwoFactorChallenge({
      codeChallenge: body.codeChallenge,
      sessionToken,
      userId: user.id,
    });
    return Response.json(
      { two_factor_required: true, challenge },
      { headers: MOBILE_APPLE_NATIVE_NO_STORE_HEADERS },
    );
  }

  const code = await createMobileExchangeCode({
    codeChallenge: body.codeChallenge,
    sessionToken,
    userId: user.id,
  });
  return Response.json(
    { code },
    { headers: MOBILE_APPLE_NATIVE_NO_STORE_HEADERS },
  );
}
