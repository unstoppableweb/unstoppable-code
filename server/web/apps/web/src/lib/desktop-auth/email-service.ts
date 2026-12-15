// In-app desktop email and password sign-in, sign-up, verification and reset
// (CAN-10018).
//
// The desktop's account screen collects the address, password and emailed
// codes; desktop main posts them here over HTTPS. These handlers call Better
// Auth server-side, which skips the catch-all `/api/auth` route, so they apply
// that route's guards themselves: email auth must be on, service accounts
// cannot sign in, and ambient cookies are never forwarded. Better Auth's
// endpoint hooks still run (the email policy plugin's per-address and
// per-address-and-IP budgets keyed on the trusted client IP, breached-password,
// closed sign-up, verification, account lockout). Better Auth's router-level
// rate limiter does not, because these are direct server calls; the per-IP
// backstop in rate-limit.ts stands in for it.
//
// A successful sign-in returns a one-time desktop authorization code bound to
// the desktop's PKCE challenge, redeemed by the ordinary token exchange. The
// Better Auth session that sign-in creates never reaches a browser, so it is
// deleted once the code is minted. Accounts with two-factor turned on get a
// challenge instead, verified by two-factor-service.ts.

import { safeErrorMeta } from '@canopy/backend-logging';
import 'server-only';

import { APIError } from 'better-auth/api';
import { z } from 'zod';
import type {
  DesktopSignInErrorCode,
  DesktopSignInStepResponse,
} from '@canopy/protocol/canopy-server/desktop-sign-in';
import { PASSWORD_MAX_LENGTH } from '@/lib/account-api-contracts';
import { isServiceAccountEmail } from '@/lib/admin/service-accounts-service';
import { auth } from '@/lib/auth';
import { resolveAuthEmail } from '@/lib/auth/email-identity';
import {
  emittedCookie,
  readSignedAuthCookie,
} from '@/lib/auth/signed-auth-cookie';
import { CLIENT_IP_HEADER, resolveTrustedClientIp } from '@/lib/client-ip';
import { recordDesktopOAuthRequestDiagnostic } from '@/lib/desktop-oauth-diagnostics';
import {
  DESKTOP_DIRECT_REDIRECT_URI,
  issueDesktopOAuthCode,
} from '@/lib/desktop-oauth-service';
import { isEmailPasswordAuthEnabledForAnonymous } from '@/lib/feature-flags/email-password-auth';
import { consumeGuestLinkTicket } from '@/lib/guest-auth-service';
import { buildCleanAuthHeaders } from '@/lib/mobile/oauth-service';
import { prisma } from '@/lib/prisma';
import {
  encryptFlowCredential,
  generateFlowSecret,
  hashFlowSecret,
  PKCE_CHALLENGE_PATTERN,
} from './flow-secrets';
import { DESKTOP_AUTH_TWO_FACTOR_TTL_MS } from './flow-service';
import { isJsonContentType, readBoundedJson } from './bounded-json';
import { consumeDesktopAuthRateLimit } from './rate-limit';
import { STASHED_TWO_FACTOR_COOKIE_PREFIX } from './two-factor-service';

const MAX_BODY_BYTES = 4096;
const emailSchema = z.string().trim().pipe(z.email().max(256));
const passwordSchema = z.string().min(1).max(PASSWORD_MAX_LENGTH);
const otpSchema = z
  .string()
  .trim()
  .regex(/^[0-9]{6}$/);
const optionalString = (max: number) =>
  z
    .string()
    .max(max)
    .nullish()
    .transform((value) => value?.trim() || null);

const signInSchema = z.strictObject({
  email: emailSchema,
  password: passwordSchema,
  codeChallenge: z.string().regex(PKCE_CHALLENGE_PATTERN),
  codeChallengeMethod: z.literal('S256'),
  state: z.string().min(1).max(512),
  clientName: z.string().trim().min(1).max(256),
  clientDeviceId: optionalString(256),
  clientVersion: optionalString(128),
  clientHostname: optionalString(256),
  guestLinkTicket: optionalString(512),
});
const signUpSchema = z.strictObject({
  email: emailSchema,
  password: passwordSchema,
});
const verifySchema = z.strictObject({ email: emailSchema, otp: otpSchema });
const requestResetSchema = z.strictObject({ email: emailSchema });
const resetSchema = z.strictObject({
  email: emailSchema,
  otp: otpSchema,
  password: passwordSchema,
});
const sessionSchema = z.object({
  token: z.string().min(1),
  user: z.object({ id: z.coerce.number().int().positive() }),
});

export interface DesktopStepResult {
  status: number;
  body: DesktopSignInStepResponse;
  retryAfterSeconds?: number;
}

function ok(body: DesktopSignInStepResponse): DesktopStepResult {
  return { status: 200, body };
}

function refuse(
  status: number,
  error: DesktopSignInErrorCode,
  retryAfterSeconds?: number,
): DesktopStepResult {
  return {
    status,
    body: {
      error,
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    },
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  };
}

/** Shared preamble: email auth on, JSON only, IP backstop, bounded body, schema. */
async function prepare<T>(
  request: Request,
  schema: z.ZodType<T>,
): Promise<
  { kind: 'ready'; body: T } | { kind: 'refused'; result: DesktopStepResult }
> {
  if (!(await isEmailPasswordAuthEnabledForAnonymous())) {
    return { kind: 'refused', result: refuse(404, 'email_auth_unavailable') };
  }
  // Before the budget, so a refused cross-site request doesn't spend it.
  if (!isJsonContentType(request)) {
    return { kind: 'refused', result: refuse(400, 'failed') };
  }
  const limited = consumeDesktopAuthRateLimit(request);
  if (limited.limited) {
    return {
      kind: 'refused',
      result: refuse(429, 'rate_limited', limited.retryAfterSeconds),
    };
  }
  let raw: unknown;
  try {
    raw = await readBoundedJson(request, MAX_BODY_BYTES);
  } catch {
    return { kind: 'refused', result: refuse(400, 'failed') };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return { kind: 'refused', result: refuse(400, 'failed') };
  }
  return { kind: 'ready', body: parsed.data };
}

/** Clean headers plus the trusted client IP Better Auth's limiter keys on. */
function authHeaders(request: Request): Headers {
  const headers = buildCleanAuthHeaders(request);
  const ip = resolveTrustedClientIp(request);
  if (ip) headers.set(CLIENT_IP_HEADER, ip);
  return headers;
}

function readErrorCode(data: unknown): string | undefined {
  return typeof data === 'object' &&
    data !== null &&
    'code' in data &&
    typeof data.code === 'string'
    ? data.code
    : undefined;
}

function retryAfter(headers: Headers): number {
  const value = Number(headers.get('Retry-After'));
  return Number.isFinite(value) && value > 0 ? Math.ceil(value) : 60;
}

/** Maps a Better Auth email endpoint failure onto the desktop vocabulary. */
function mapAuthFailure(
  status: number,
  code: string | undefined,
  headers: Headers,
): DesktopStepResult {
  switch (code) {
    case 'EMAIL_AUTH_UNAVAILABLE':
      return refuse(404, 'email_auth_unavailable');
    case 'EMAIL_NOT_VERIFIED':
      return ok({ result: 'verification_required' });
    case 'INVALID_OTP':
      return refuse(400, 'invalid_code');
    case 'OTP_EXPIRED':
      return refuse(400, 'code_expired');
    case 'TOO_MANY_ATTEMPTS':
    case 'RATE_LIMITED':
      return refuse(429, 'rate_limited', retryAfter(headers));
    case 'PASSWORD_TOO_SHORT':
    case 'PASSWORD_TOO_LONG':
    case 'PASSWORD_COMPROMISED':
      return refuse(400, 'password_rejected');
    case 'EMAIL_DELIVERY_UNAVAILABLE':
      return refuse(503, 'email_delivery_unavailable');
    case 'SIGN_UP_CLOSED':
      return refuse(403, 'signup_closed');
    default:
      break;
  }
  if (status === 429) return refuse(429, 'rate_limited', retryAfter(headers));
  if (status === 404) return refuse(404, 'email_auth_unavailable');
  if (status >= 500) return refuse(503, 'failed');
  return refuse(401, 'invalid_credentials');
}

function mapThrown(error: unknown): DesktopStepResult {
  if (error instanceof APIError) {
    const code =
      typeof error.body === 'object' &&
      error.body !== null &&
      'code' in error.body &&
      typeof error.body.code === 'string'
        ? error.body.code
        : undefined;
    return mapAuthFailure(error.statusCode, code, new Headers(error.headers));
  }
  recordDesktopOAuthRequestDiagnostic('warn', 'desktop_auth_email.unavailable');
  return refuse(503, 'failed');
}

/** Deletes any session cookie a Better Auth email endpoint emitted. */
async function deleteEmittedSession(headers: Headers): Promise<void> {
  const context = await auth.$context;
  const cookie = emittedCookie(headers, context.authCookies.sessionToken.name);
  const token = cookie ? readSignedAuthCookie(cookie, context.secret) : null;
  if (token) await prisma.session.deleteMany({ where: { token } });
}

export async function signInDesktopEmail(
  request: Request,
): Promise<DesktopStepResult> {
  const prepared = await prepare(request, signInSchema);
  if (prepared.kind === 'refused') return prepared.result;
  const body = prepared.body;
  if (isServiceAccountEmail(body.email))
    return refuse(401, 'invalid_credentials');

  let orphanToken: string | undefined;
  try {
    // An alias signs in to its mailbox's stored account.
    const resolved = await resolveAuthEmail(prisma, body.email, {
      mode: 'sign-in',
    });
    if (!resolved) return refuse(401, 'invalid_credentials');
    if (isServiceAccountEmail(resolved.email)) {
      return refuse(401, 'invalid_credentials');
    }
    const response = await auth.api.signInEmail({
      body: { email: resolved.email, password: body.password },
      headers: authHeaders(request),
      asResponse: true,
    });
    const context = await auth.$context;
    const sessionCookie = emittedCookie(
      response.headers,
      context.authCookies.sessionToken.name,
    );
    orphanToken = sessionCookie
      ? (readSignedAuthCookie(sessionCookie, context.secret) ?? undefined)
      : undefined;
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      return mapAuthFailure(
        response.status,
        readErrorCode(data),
        response.headers,
      );
    }

    if (
      typeof data === 'object' &&
      data !== null &&
      'twoFactorRedirect' in data &&
      data.twoFactorRedirect === true
    ) {
      const name = context.createAuthCookie('two_factor').name;
      const value = emittedCookie(response.headers, name);
      const identifier = value
        ? readSignedAuthCookie(value, context.secret)
        : null;
      if (!value || !identifier) throw new Error('Missing two-factor cookie');
      const proof = await prisma.verification.findFirst({
        where: { identifier, expiresAt: { gt: new Date() } },
      });
      const userId = Number(proof?.value);
      if (!Number.isSafeInteger(userId) || userId <= 0) {
        throw new Error('Invalid two-factor identity');
      }
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (
        !user?.twoFactorEnabled ||
        !user.emailVerified ||
        user.isAnonymous ||
        user.isServiceAccount ||
        user.email !== resolved.email
      ) {
        throw new Error('Invalid two-factor identity');
      }
      const statusRefusal = accountStatusRefusal(user.status);
      if (statusRefusal) return statusRefusal;
      const challenge = generateFlowSecret();
      const now = new Date();
      await prisma.$transaction(async (tx) => {
        const guestUserId = body.guestLinkTicket
          ? await consumeGuestLinkTicket(body.guestLinkTicket, tx)
          : null;
        await tx.desktopAuthFlow.create({
          data: {
            startCodeHash: hashFlowSecret(generateFlowSecret()),
            challengeCodeHash: hashFlowSecret(challenge),
            provider: 'email',
            state: encryptFlowCredential(body.state),
            codeChallenge: body.codeChallenge,
            redirectUri: DESKTOP_DIRECT_REDIRECT_URI,
            clientName: body.clientName,
            clientDeviceId: body.clientDeviceId,
            clientVersion: body.clientVersion,
            clientHostname: body.clientHostname,
            createdIp: resolveTrustedClientIp(request),
            userAgent: request.headers.get('user-agent')?.slice(0, 512) ?? null,
            sessionTokenCiphertext: encryptFlowCredential(
              `${STASHED_TWO_FACTOR_COOKIE_PREFIX}${JSON.stringify({ name, value, identifier })}`,
            ),
            startedAt: now,
            completedAt: now,
            expiresAt: new Date(now.getTime() + DESKTOP_AUTH_TWO_FACTOR_TTL_MS),
            userId,
            guestUserId,
          },
        });
      });
      recordDesktopOAuthRequestDiagnostic(
        'info',
        'desktop_auth_email.outcome',
        {
          outcome: 'two_factor_required',
        },
      );
      return ok({ result: 'two_factor_required', challenge });
    }

    const session = sessionSchema.parse(data);
    orphanToken = session.token;
    const current = await auth.api.getSession({
      headers: new Headers({ authorization: `Bearer ${session.token}` }),
      query: { disableCookieCache: true },
    });
    if (
      !current ||
      Number(current.user.id) !== session.user.id ||
      current.user.email !== resolved.email ||
      !current.user.emailVerified ||
      current.user.isAnonymous ||
      current.user.isServiceAccount
    ) {
      throw new Error('Invalid password session');
    }
    const owner = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { status: true },
    });
    const statusRefusal = accountStatusRefusal(owner?.status);
    if (statusRefusal) return statusRefusal;

    const code = await prisma.$transaction(async (tx) => {
      const guestUserId = body.guestLinkTicket
        ? await consumeGuestLinkTicket(body.guestLinkTicket, tx)
        : null;
      return issueDesktopOAuthCode(tx, {
        userId: session.user.id,
        state: body.state,
        codeChallenge: body.codeChallenge,
        redirectUri: DESKTOP_DIRECT_REDIRECT_URI,
        clientName: body.clientName,
        clientDeviceId: body.clientDeviceId,
        clientVersion: body.clientVersion,
        clientHostname: body.clientHostname,
        createdIp: resolveTrustedClientIp(request),
        userAgent: request.headers.get('user-agent'),
        guestUserId,
      });
    });
    recordDesktopOAuthRequestDiagnostic('info', 'desktop_auth_email.outcome', {
      outcome: 'completed',
    });
    return ok({ result: 'code', code });
  } catch (error) {
    return mapThrown(error);
  } finally {
    // The password session never reaches a browser. The desktop credential
    // is the API key the exchange mints, so this session is never needed.
    // Best effort: a cleanup failure is logged and never replaces the
    // outcome already decided above.
    if (orphanToken) {
      try {
        await prisma.session.deleteMany({ where: { token: orphanToken } });
      } catch (error) {
        recordDesktopOAuthRequestDiagnostic(
          'warn',
          'desktop_auth_email.session_cleanup_failed',
          safeErrorMeta(error),
        );
      }
    }
  }
}

function accountStatusRefusal(
  status: string | undefined,
): DesktopStepResult | null {
  if (status === 'ACTIVE') return null;
  if (status === 'PENDING') return refuse(403, 'account_pending');
  return refuse(403, 'account_inactive');
}

export async function signUpDesktopEmail(
  request: Request,
): Promise<DesktopStepResult> {
  const prepared = await prepare(request, signUpSchema);
  if (prepared.kind === 'refused') return prepared.result;
  const body = prepared.body;
  if (isServiceAccountEmail(body.email)) return refuse(400, 'failed');
  try {
    const response = await auth.api.signUpEmail({
      // Names stay editable in account settings; sign-up asks for none, as
      // on the web.
      body: { name: '', email: body.email, password: body.password },
      headers: authHeaders(request),
      asResponse: true,
    });
    await deleteEmittedSession(response.headers);
    if (!response.ok) {
      const data: unknown = await response.json().catch(() => null);
      return mapAuthFailure(
        response.status,
        readErrorCode(data),
        response.headers,
      );
    }
    // New and existing addresses get the same next step, as on the web.
    return ok({ result: 'verification_required' });
  } catch (error) {
    return mapThrown(error);
  }
}

export async function verifyDesktopEmail(
  request: Request,
): Promise<DesktopStepResult> {
  const prepared = await prepare(request, verifySchema);
  if (prepared.kind === 'refused') return prepared.result;
  try {
    const response = await auth.api.verifyEmailOTP({
      body: { email: prepared.body.email, otp: prepared.body.otp },
      headers: authHeaders(request),
      asResponse: true,
    });
    await deleteEmittedSession(response.headers);
    if (!response.ok) {
      const data: unknown = await response.json().catch(() => null);
      return mapAuthFailure(
        response.status,
        readErrorCode(data),
        response.headers,
      );
    }
    return ok({ result: 'ok' });
  } catch (error) {
    return mapThrown(error);
  }
}

export async function requestDesktopPasswordReset(
  request: Request,
): Promise<DesktopStepResult> {
  const prepared = await prepare(request, requestResetSchema);
  if (prepared.kind === 'refused') return prepared.result;
  try {
    const response = await auth.api.requestPasswordResetEmailOTP({
      body: { email: prepared.body.email },
      headers: authHeaders(request),
      asResponse: true,
    });
    if (!response.ok) {
      const data: unknown = await response.json().catch(() => null);
      return mapAuthFailure(
        response.status,
        readErrorCode(data),
        response.headers,
      );
    }
    return ok({ result: 'ok' });
  } catch (error) {
    return mapThrown(error);
  }
}

export async function resetDesktopPassword(
  request: Request,
): Promise<DesktopStepResult> {
  const prepared = await prepare(request, resetSchema);
  if (prepared.kind === 'refused') return prepared.result;
  try {
    const response = await auth.api.resetPasswordEmailOTP({
      body: {
        email: prepared.body.email,
        otp: prepared.body.otp,
        password: prepared.body.password,
      },
      headers: authHeaders(request),
      asResponse: true,
    });
    await deleteEmittedSession(response.headers);
    if (!response.ok) {
      const data: unknown = await response.json().catch(() => null);
      return mapAuthFailure(
        response.status,
        readErrorCode(data),
        response.headers,
      );
    }
    return ok({ result: 'ok' });
  } catch (error) {
    return mapThrown(error);
  }
}
