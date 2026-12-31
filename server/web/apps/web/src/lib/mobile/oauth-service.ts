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
import { isUdMobileSignInAccepted } from '@/lib/mobile/sign-in-options';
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

export const MOBILE_OAUTH_BROWSER_LEG_TTL_MS = 10 * 60 * 1000;

export const MOBILE_OAUTH_TWO_FACTOR_CHALLENGE_TTL_MS = 5 * 60 * 1000;

const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

const MOBILE_DEEP_LINK_HOST = 'auth';
const MOBILE_DEEP_LINK_PATHS = new Set(['', '/', '/done']);
const MOBILE_OAUTH_ENCRYPTION_INFO = 'mobile-oauth-session-token';
const ALLOWED_FORWARDED_PROTOCOLS = new Set(['http', 'https']);

export const MOBILE_OAUTH_NONCE_COOKIE = 'mobile_oauth_nonce';
const MOBILE_OAUTH_NONCE_COOKIE_PATH = '/api/mobile';

export function mobileOAuthNonceCookieName(startCode: string): string {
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

function resolveMobileRedirectPolicy(
  request: Request,
): MobileRedirectPolicy | null {
  const delegatedFrontendOrigin = resolveDelegatedLegacyFrontendOrigin(request);
  const hostHeader = delegatedFrontendOrigin
    ? new URL(delegatedFrontendOrigin).host
    : request.headers.get('host');
  const host = hostHeader?.toLowerCase().replace(/:\d+$/, '') ?? null;
  const appLinkBrand = resolveAndroidAppLinkBrand(host);
  const brand =
    resolveBrandFromHost(hostHeader) ??
    (appLinkBrand ? resolveBrandById(appLinkBrand.id) : null);
  if (!brand) return null;

  return {
    scheme: brand.internalName,
    appLinkHost: appLinkBrand?.id === brand.id ? host : null,
  };
}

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

function clearNonceCookies(request: Request, startCode: string): string[] {
  return [
    clearNonceCookie(request, mobileOAuthNonceCookieName(startCode)),
    clearNonceCookie(request, MOBILE_OAUTH_NONCE_COOKIE),
  ];
}

function readBrowserNonce(request: Request, startCode: string): string | null {
  return (
    readCookieValue(request, mobileOAuthNonceCookieName(startCode)) ??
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
    if (!isUdMobileSignInAccepted()) {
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

  try {
    await prisma.mobileOAuthCode.deleteMany({
      where: { expiresAt: { lt: new Date() } },
    });
  } catch {}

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
    return new Response('Failed to start login', { status: 502 });
  }

  const data: unknown = await res.json().catch(() => null);
  const target =
    data && typeof data === 'object' && 'url' in data ? data.url : null;
  if (typeof target !== 'string' || !isHttpsUrl(target)) {
    return new Response('Failed to start login', { status: 502 });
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

function mintExchangeCode(sessionToken: string, now: Date): MintedExchangeCode {
  const code = generateCode();
  return {
    code,
    hash: hashApiKey(code),
    sessionTokenCiphertext: encryptSessionToken(sessionToken),
    expiresAt: new Date(now.getTime() + MOBILE_OAUTH_CODE_TTL_MS),
  };
}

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

  const browserNonce = readBrowserNonce(request, startCode);
  if (!browserNonce) {
    logCompleteOutcome('nonce_missing', flow.createdAt);
    return invalidFlowResponse();
  }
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

const MOBILE_APPLE_NATIVE_MAX_IDENTITY_TOKEN_LENGTH = 4096;
const MOBILE_APPLE_NATIVE_MAX_NONCE_LENGTH = 256;
const MOBILE_APPLE_NATIVE_MAX_NAME_LENGTH = 200;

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

async function signInWithAppleNative(
  body: AppleNativeSignInBody,
  request: Request,
): Promise<string | null> {
  try {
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
    logger.error('Apple native sign-in failed', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function resolveMobileAppleNative(
  request: Request,
): Promise<Response> {
  if (!isAppleSignInConfigured()) {
    return mobileAppleNativeJsonError(404, 'Apple login is not available');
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
      'Invalid mobile Apple login request',
    );
  }

  try {
    await prisma.mobileOAuthCode.deleteMany({
      where: { expiresAt: { lt: new Date() } },
    });
  } catch {}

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
