// Second-factor verification for in-app desktop sign-in (CAN-10018).
//
// A provider or password sign-in for an account with two-factor turned on
// stops at a single-use challenge (see flow-service.ts and email-service.ts).
// The person enters their authenticator or backup code in the desktop, and
// desktop main sends it here with the challenge and the PKCE verifier. Only a
// verified code produces a desktop authorization code; nothing on this path
// skips the factor. Mirrors the mobile verify flow's checks
// (lib/mobile/oauth-service.ts), keyed to the desktop flow table.

import 'server-only';

import { safeErrorMeta } from '@canopy/backend-logging';
import { APIError } from 'better-auth/api';
import { z } from 'zod';
import { auth } from '@/lib/auth';
import { requireRequestBudget } from '@/lib/auth/security-state';
import {
  emittedCookie,
  readSignedAuthCookie,
} from '@/lib/auth/signed-auth-cookie';
import { consumeTwoFactorRateLimitForKey } from '@/lib/account/two-factor-session-service';
import { recordDesktopOAuthRequestDiagnostic } from '@/lib/desktop-oauth-diagnostics';
import { issueDesktopOAuthCode } from '@/lib/desktop-oauth-service';
import { prisma } from '@/lib/prisma';
import {
  decryptFlowCredential,
  FlowSecretError,
  hashFlowSecret,
  PKCE_VERIFIER_PATTERN,
  verifierMatchesChallenge,
} from './flow-secrets';

/** Prefix for a stashed Better Auth two-factor cookie (password sign-in). */
export const STASHED_TWO_FACTOR_COOKIE_PREFIX = '2fa-cookie:';

export class DesktopTwoFactorError extends Error {
  constructor(
    public readonly status: 400 | 429,
    public readonly code: 'invalid_code' | 'flow_expired' | 'rate_limited',
    public readonly retryAfterSeconds?: number,
  ) {
    super(code);
    this.name = 'DesktopTwoFactorError';
  }
}

const stashedCookieSchema = z.object({
  name: z.string(),
  value: z.string(),
  identifier: z.string(),
});
const verifiedSessionSchema = z.object({
  token: z.string().min(1),
  user: z.object({ id: z.coerce.number().int().positive() }),
});

function expired(): never {
  throw new DesktopTwoFactorError(400, 'flow_expired');
}

function wrongCode(): never {
  throw new DesktopTwoFactorError(400, 'invalid_code');
}

async function verifyWithHeaders(
  headers: Headers,
  code: string,
): Promise<Response> {
  const body = { code, trustDevice: false };
  const totp = await auth.api.verifyTOTP({ body, headers, asResponse: true });
  // A rate-limited TOTP must not spend another attempt on the backup code.
  if (totp.ok || totp.status === 429) return totp;
  return auth.api.verifyBackupCode({ body, headers, asResponse: true });
}

function retryAfterSeconds(headers: HeadersInit | undefined): number {
  const value = Number(new Headers(headers).get('Retry-After'));
  return Number.isFinite(value) && value > 0 ? value : 600;
}

/** Maps a refused verify response: a 429 is a rate limit, not a wrong code. */
function rejectVerify(response: Response): never {
  if (response.status === 429) {
    throw new DesktopTwoFactorError(
      429,
      'rate_limited',
      retryAfterSeconds(response.headers),
    );
  }
  wrongCode();
}

/**
 * Removes sessions a password replay created. Best effort: a failure is
 * logged and never replaces the outcome being returned or thrown.
 */
async function deleteOrphanSessions(tokens: Set<string>): Promise<void> {
  if (tokens.size === 0) return;
  try {
    await prisma.session.deleteMany({ where: { token: { in: [...tokens] } } });
  } catch (error) {
    recordDesktopOAuthRequestDiagnostic(
      'warn',
      'desktop_auth_flow.session_cleanup_failed',
      safeErrorMeta(error),
    );
  }
}

export interface DesktopTwoFactorInput {
  challenge: unknown;
  code: unknown;
  codeVerifier: unknown;
  userAgent: string | null;
}

/**
 * Verifies the second factor and returns a desktop authorization code bound
 * to the flow's redirect URI and PKCE challenge, for the ordinary token
 * exchange. A wrong code leaves the challenge usable until its attempt budget
 * or expiry runs out.
 */
export async function verifyDesktopTwoFactor(
  input: DesktopTwoFactorInput,
): Promise<{ code: string }> {
  const challenge =
    typeof input.challenge === 'string' ? input.challenge.trim() : '';
  const code = typeof input.code === 'string' ? input.code.trim() : '';
  const codeVerifier =
    typeof input.codeVerifier === 'string' ? input.codeVerifier.trim() : '';
  if (
    !challenge ||
    !code ||
    code.length > 64 ||
    !PKCE_VERIFIER_PATTERN.test(codeVerifier)
  ) {
    expired();
  }

  const challengeCodeHash = hashFlowSecret(challenge);
  const row = await prisma.desktopAuthFlow.findUnique({
    where: { challengeCodeHash },
  });
  // Rejected before Better Auth sees anything: unknown, spent, cancelled,
  // expired, or a verifier that is not this flow's.
  if (
    !row ||
    row.cancelledAt ||
    row.expiresAt <= new Date() ||
    !row.sessionTokenCiphertext ||
    typeof row.userId !== 'number' ||
    !verifierMatchesChallenge(codeVerifier, row.codeChallenge)
  ) {
    expired();
  }
  const userId = row.userId;

  const rateKey = `desktop-2fa:${challengeCodeHash}`;
  const limited = consumeTwoFactorRateLimitForKey(rateKey);
  if (limited) {
    throw new DesktopTwoFactorError(
      429,
      'rate_limited',
      limited.retryAfterSeconds,
    );
  }
  try {
    await requireRequestBudget(rateKey, 5, 600_000);
  } catch {
    // The challenge may expire before the 10-minute window ends; never tell
    // the person to wait past the point where they must start again anyway.
    const challengeLeftSeconds = Math.ceil(
      (row.expiresAt.getTime() - Date.now()) / 1000,
    );
    throw new DesktopTwoFactorError(
      429,
      'rate_limited',
      Math.max(1, Math.min(600, challengeLeftSeconds)),
    );
  }

  // Every session token the password replay may have created: the emitted
  // cookie's and the response body's, which should match but are each
  // removed in case they don't.
  const orphanTokens = new Set<string>();
  try {
    // Verify first, outside any transaction: Better Auth uses its own pool
    // connections and side effects (attempt counters, the session a password
    // replay creates), so none of it may run under a held lock. A concurrent
    // verify of the same challenge can pass here too; the atomic claim below
    // lets exactly one of them mint, and the loser's session is removed.
    const stashed = decryptFlowCredential(row.sessionTokenCiphertext);
    let passwordSession = false;
    if (stashed.startsWith(STASHED_TWO_FACTOR_COOKIE_PREFIX)) {
      // Password sign-in: Better Auth issued only its temporary two-factor
      // cookie. Replaying it to the verify endpoints creates the session;
      // that session never reaches a browser, so it is always removed.
      const saved = stashedCookieSchema.parse(
        JSON.parse(stashed.slice(STASHED_TWO_FACTOR_COOKIE_PREFIX.length)),
      );
      const context = await auth.$context;
      if (
        saved.name !== context.createAuthCookie('two_factor').name ||
        readSignedAuthCookie(saved.value, context.secret) !== saved.identifier
      ) {
        expired();
      }
      // The cookie must still prove this challenge's own user.
      const proof = await prisma.verification.findFirst({
        where: {
          identifier: saved.identifier,
          expiresAt: { gt: new Date() },
          value: String(userId),
        },
      });
      if (!proof) expired();
      const headers = new Headers({ cookie: `${saved.name}=${saved.value}` });
      if (input.userAgent) headers.set('user-agent', input.userAgent);
      const response = await verifyWithHeaders(headers, code);
      if (!response.ok) rejectVerify(response);
      const issuedCookie = emittedCookie(
        response.headers,
        context.authCookies.sessionToken.name,
      );
      const cookieToken = issuedCookie
        ? readSignedAuthCookie(issuedCookie, context.secret)
        : null;
      if (cookieToken) orphanTokens.add(cookieToken);
      const parsed = verifiedSessionSchema.parse(await response.json());
      orphanTokens.add(parsed.token);
      if (parsed.user.id !== userId) expired();
      passwordSession = true;
    } else {
      // Provider sign-in: the stashed value is the browser's own new session.
      // Verify the factor against it as a bearer; the browser keeps that
      // session, as a web sign-in would.
      const existing = await auth.api.getSession({
        headers: new Headers({ authorization: `Bearer ${stashed}` }),
        query: { disableCookieCache: true },
      });
      if (!existing || Number(existing.user.id) !== userId) expired();
      const headers = new Headers({ authorization: `Bearer ${stashed}` });
      if (input.userAgent) headers.set('user-agent', input.userAgent);
      const response = await verifyWithHeaders(headers, code);
      if (!response.ok) rejectVerify(response);
    }

    const owner = await prisma.user.findUnique({
      where: { id: userId },
      select: { status: true, isAnonymous: true, isServiceAccount: true },
    });
    if (
      !owner ||
      owner.status !== 'ACTIVE' ||
      owner.isAnonymous ||
      owner.isServiceAccount
    ) {
      expired();
    }

    // Claim the challenge and mint the code atomically: a challenge spent,
    // cancelled or expired meanwhile mints nothing.
    const desktopCode = await prisma.$transaction(async (tx) => {
      const spent = await tx.desktopAuthFlow.updateMany({
        where: {
          id: row.id,
          challengeCodeHash,
          cancelledAt: null,
          expiresAt: { gt: new Date() },
        },
        data: { challengeCodeHash: null, sessionTokenCiphertext: null },
      });
      if (spent.count !== 1) return null;
      return issueDesktopOAuthCode(tx, {
        userId,
        state: decryptFlowCredential(row.state),
        codeChallenge: row.codeChallenge,
        redirectUri: row.redirectUri,
        clientName: row.clientName,
        clientDeviceId: row.clientDeviceId,
        clientVersion: row.clientVersion,
        clientHostname: row.clientHostname,
        createdIp: row.createdIp,
        userAgent: row.userAgent,
        guestUserId: row.guestUserId,
      });
    });
    if (desktopCode === null) expired();
    if (passwordSession) await deleteOrphanSessions(orphanTokens);
    orphanTokens.clear();
    recordDesktopOAuthRequestDiagnostic('info', 'desktop_auth_flow.outcome', {
      outcome: 'two_factor_verified',
    });
    return { code: desktopCode };
  } catch (error) {
    await deleteOrphanSessions(orphanTokens);
    if (error instanceof FlowSecretError) expired();
    if (error instanceof APIError && error.statusCode === 429) {
      throw new DesktopTwoFactorError(
        429,
        'rate_limited',
        retryAfterSeconds(error.headers),
      );
    }
    if (error instanceof DesktopTwoFactorError) {
      recordDesktopOAuthRequestDiagnostic('warn', 'desktop_auth_flow.outcome', {
        outcome: 'two_factor_rejected',
        reason: error.code,
      });
    }
    throw error;
  }
}
