import {
  BETTER_AUTH_COOKIES,
  type TwoFactorSessionRequest,
} from '@/lib/account-api-contracts';
import { authForRequest } from '@/lib/auth';
import { resolveTrustedClientIp } from '@/lib/client-ip';
import { readFirstCookieValue } from '@/lib/cookie-header';
import {
  buildTwoFactorProofCookies,
  createTwoFactorCookieValue,
  getBearerTokenFromHeaders,
  sessionScopeFromSetCookies,
} from '@/lib/two-factor-session';

export interface CompletedTwoFactorSession {
  setCookies: string[];
  completionCookies: string[];
}

export interface RateLimitedTwoFactorSession {
  status: 'rate-limited';
  retryAfterSeconds: number;
}

export type CompleteTwoFactorSessionResult =
  | CompletedTwoFactorSession
  | RateLimitedTwoFactorSession
  | null;

const TWO_FACTOR_RATE_LIMIT_MAX = 3;
const TWO_FACTOR_RATE_LIMIT_WINDOW_MS = 10 * 1000;

const twoFactorRateLimit = new Map<
  string,
  { count: number; windowStartedAt: number }
>();

function pruneExpiredTwoFactorRateLimitEntries(now: number): void {
  for (const [key, entry] of twoFactorRateLimit) {
    if (now - entry.windowStartedAt >= TWO_FACTOR_RATE_LIMIT_WINDOW_MS) {
      twoFactorRateLimit.delete(key);
    }
  }
}

function getTwoFactorRateLimitKey(headers: Headers): string {
  const cookieHeader = headers.get('cookie');
  const sessionToken =
    readFirstCookieValue(cookieHeader, BETTER_AUTH_COOKIES.sessionToken) ??
    readFirstCookieValue(cookieHeader, BETTER_AUTH_COOKIES.sessionTokenSecure);
  if (sessionToken) {
    return `session:${sessionToken}`;
  }

  const twoFactorToken =
    readFirstCookieValue(cookieHeader, BETTER_AUTH_COOKIES.twoFactor) ??
    readFirstCookieValue(cookieHeader, BETTER_AUTH_COOKIES.twoFactorSecure);
  if (twoFactorToken) {
    return `two-factor:${twoFactorToken}`;
  }

  // A cookie-less bearer client (e.g. mobile, now that bearer() is global) would
  // otherwise collapse onto the shared IP bucket; key it by the bearer token so
  // each client is limited independently rather than as one IP.
  const bearerToken = getBearerTokenFromHeaders(headers);
  if (bearerToken) {
    return `bearer:${bearerToken}`;
  }

  return `ip:${resolveTrustedClientIp({ headers }) ?? 'unknown'}`;
}

// Keyed variant so callers with no cookies/bearer (the mobile 2FA challenge
// flow) can scope the limit to their own key instead of collapsing onto the
// shared IP bucket. Same 3-per-10s window as the header-based path.
export function consumeTwoFactorRateLimitForKey(
  key: string,
): RateLimitedTwoFactorSession | null {
  const now = Date.now();
  pruneExpiredTwoFactorRateLimitEntries(now);
  const existing = twoFactorRateLimit.get(key);

  if (
    !existing ||
    now - existing.windowStartedAt >= TWO_FACTOR_RATE_LIMIT_WINDOW_MS
  ) {
    twoFactorRateLimit.set(key, { count: 1, windowStartedAt: now });
    return null;
  }

  if (existing.count >= TWO_FACTOR_RATE_LIMIT_MAX) {
    return {
      status: 'rate-limited',
      retryAfterSeconds: Math.ceil(
        (existing.windowStartedAt + TWO_FACTOR_RATE_LIMIT_WINDOW_MS - now) /
          1000,
      ),
    };
  }

  existing.count += 1;
  return null;
}

function consumeTwoFactorRateLimit(
  headers: Headers,
): RateLimitedTwoFactorSession | null {
  return consumeTwoFactorRateLimitForKey(getTwoFactorRateLimitKey(headers));
}

function splitSetCookieHeader(setCookie: string): string[] {
  const result: string[] = [];
  let start = 0;
  let i = 0;

  while (i < setCookie.length) {
    if (setCookie[i] === ',') {
      let j = i + 1;
      while (j < setCookie.length && setCookie[j] === ' ') j++;
      while (
        j < setCookie.length &&
        setCookie[j] !== '=' &&
        setCookie[j] !== ';' &&
        setCookie[j] !== ','
      ) {
        j++;
      }

      if (j < setCookie.length && setCookie[j] === '=') {
        const part = setCookie.slice(start, i).trim();
        if (part) result.push(part);
        start = i + 1;
        while (start < setCookie.length && setCookie[start] === ' ') start++;
        i = start;
        continue;
      }
    }

    i++;
  }

  const last = setCookie.slice(start).trim();
  if (last) result.push(last);
  return result;
}

function getCookieValueFromSetCookie(
  setCookie: string,
  name: string,
): string | null {
  const [nameValue] = setCookie.split(';', 1);
  const separator = nameValue.indexOf('=');

  if (separator <= 0 || nameValue.slice(0, separator) !== name) {
    return null;
  }

  return nameValue.slice(separator + 1);
}

function getSessionTokenFromSetCookies(setCookies: string[]): string | null {
  for (const setCookie of setCookies) {
    const secureValue = getCookieValueFromSetCookie(
      setCookie,
      BETTER_AUTH_COOKIES.sessionTokenSecure,
    );
    if (secureValue) return secureValue;

    const value = getCookieValueFromSetCookie(
      setCookie,
      BETTER_AUTH_COOKIES.sessionToken,
    );
    if (value) return value;
  }

  return null;
}

function getUserIdFromResponseBody(body: unknown): number | null {
  if (typeof body !== 'object' || body === null || !('user' in body)) {
    return null;
  }

  const user = body.user;
  if (typeof user !== 'object' || user === null || !('id' in user)) {
    return null;
  }

  const userId = Number(user.id);
  return Number.isFinite(userId) ? userId : null;
}

async function verifyTwoFactorCode(input: {
  code: string;
  trustDevice: boolean;
  purpose: 'login' | 'setup';
  headers: Headers;
}): Promise<Response | null> {
  const body = {
    code: input.code,
    trustDevice: input.trustDevice,
  };
  // Verification sets session cookies, so it must run on the instance that
  // serves this ingress to write the matching cookie scope.
  const requestAuth = authForRequest(input.headers);
  const totpResponse = await requestAuth.api.verifyTOTP({
    body,
    headers: input.headers,
    asResponse: true,
  });

  if (totpResponse.ok) {
    return totpResponse;
  }

  if (input.purpose === 'setup') {
    return null;
  }

  const backupCodeResponse = await requestAuth.api.verifyBackupCode({
    body,
    headers: input.headers,
    asResponse: true,
  });

  return backupCodeResponse.ok ? backupCodeResponse : null;
}

export async function completeTwoFactorSession(input: {
  body: TwoFactorSessionRequest;
  headers: Headers;
  fallbackSessionToken: string | null;
}): Promise<CompleteTwoFactorSessionResult> {
  const rateLimitResult = consumeTwoFactorRateLimit(input.headers);
  if (rateLimitResult) {
    return rateLimitResult;
  }

  const betterAuthResponse = await verifyTwoFactorCode({
    code: input.body.code,
    trustDevice: input.body.trustDevice === true,
    purpose: input.body.purpose ?? 'login',
    headers: input.headers,
  });

  if (!betterAuthResponse) {
    return null;
  }

  const setCookies = splitSetCookieHeader(
    betterAuthResponse.headers.get('set-cookie') ?? '',
  );
  const sessionToken =
    getSessionTokenFromSetCookies(setCookies) ?? input.fallbackSessionToken;

  if (!sessionToken) {
    return null;
  }

  const responseBody: unknown = await betterAuthResponse.json();
  const userId = getUserIdFromResponseBody(responseBody);

  if (userId === null) {
    return null;
  }

  return {
    setCookies,
    // Scoped like the session cookie written in this same response, so it is
    // honored wherever that session is presented. Without a session cookie in
    // the response, the ingress decides.
    completionCookies: buildTwoFactorProofCookies(input.headers, {
      sessionScope: sessionScopeFromSetCookies(setCookies),
      value: createTwoFactorCookieValue({
        userId,
        sessionToken,
        trusted: input.body.trustDevice === true,
      }),
      trusted: input.body.trustDevice === true,
    }),
  };
}
