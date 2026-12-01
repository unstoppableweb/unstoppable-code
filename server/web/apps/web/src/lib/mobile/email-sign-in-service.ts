import { APIError } from 'better-auth/api';
import { z } from 'zod';
import { auth } from '@/lib/auth';
import { CLIENT_IP_HEADER, resolveTrustedClientIp } from '@/lib/client-ip';
import { isEmailPasswordAuthEnabledForAnonymous } from '@/lib/feature-flags/email-password-auth';
import {
  emittedCookie,
  readSignedAuthCookie,
} from '@/lib/auth/signed-auth-cookie';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  buildCleanAuthHeaders,
  createMobileExchangeCode,
  createMobileTwoFactorChallenge,
} from './oauth-service';
import { resolveAuthEmail } from '@/lib/auth/email-identity';
import { consumeMobileOAuthRateLimit } from './rate-limit';
import type { MobileEmailSignInResult } from './email-auth-contracts';

const log = loggerFor('mobile-email-auth');
const inputSchema = z.strictObject({
  // Trim first, like the web policy hook, so padded input validates.
  email: z.string().trim().pipe(z.email().max(256)),
  password: z.string().min(1).max(128),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code_challenge_method: z.literal('S256'),
});
const signInResponse = z.object({
  token: z.string().min(1),
  user: z.object({ id: z.coerce.number().int().positive() }),
});

function result(
  body: MobileEmailSignInResult,
  status = 200,
  headers: HeadersInit = {},
): Response {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'private, no-store', ...headers },
  });
}

async function boundedBody(request: Request): Promise<unknown> {
  if (!request.body) throw new Error('Missing request body');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.length;
      if (length > 4096) {
        await reader.cancel();
        throw new Error('Request body too large');
      }
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    reader.releaseLock();
  }
}

export async function signInMobileEmail(request: Request): Promise<Response> {
  if (!(await isEmailPasswordAuthEnabledForAnonymous()))
    return result({ error: 'EMAIL_AUTH_UNAVAILABLE' }, 404);
  const backstop = consumeMobileOAuthRateLimit(request);
  if (backstop.limited)
    return result({ error: 'RATE_LIMITED' }, 429, {
      'Retry-After': String(backstop.retryAfterSeconds),
    });
  let raw: unknown;
  try {
    raw = await boundedBody(request);
  } catch {
    return result({ error: 'INVALID_REQUEST' }, 400);
  }
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) return result({ error: 'INVALID_REQUEST' }, 400);
  const body = parsed.data;
  // Ambient browser sessions, bearer auth, trusted-device and 2FA cookies are
  // never forwarded. A mobile password exchange must prove its own factors.
  const headers = buildCleanAuthHeaders(request);
  const ip = resolveTrustedClientIp(request);
  if (ip) headers.set(CLIENT_IP_HEADER, ip);
  let orphanToken: string | undefined;
  try {
    // An alias signs in to its mailbox's stored account; the policy hook
    // resolves again inside signInEmail, which is idempotent.
    const resolved = await resolveAuthEmail(prisma, body.email, {
      mode: 'sign-in',
    });
    if (!resolved) return result({ error: 'INVALID_REQUEST' }, 400);
    const response = await auth.api.signInEmail({
      body: { email: resolved.email, password: body.password },
      headers,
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
    const data: unknown = await response.json();
    if (!response.ok) {
      const code =
        typeof data === 'object' && data !== null && 'code' in data
          ? data.code
          : undefined;
      if (response.status === 404 || code === 'EMAIL_AUTH_UNAVAILABLE')
        return result({ error: 'EMAIL_AUTH_UNAVAILABLE' }, 404);
      if (code === 'EMAIL_NOT_VERIFIED')
        return result({ verification_required: true });
      if (response.status === 429)
        return result({ error: 'RATE_LIMITED' }, 429, {
          'Retry-After': response.headers.get('Retry-After') ?? '60',
        });
      return result(
        {
          error:
            response.status >= 500 ? 'AUTH_UNAVAILABLE' : 'INVALID_CREDENTIALS',
        },
        response.status >= 500 ? 503 : 401,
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
      if (!value || !identifier)
        throw new Error('Missing validated two-factor cookie');
      const proof = await prisma.verification.findFirst({
        where: { identifier, expiresAt: { gt: new Date() } },
      });
      const userId = Number(proof?.value);
      if (!Number.isSafeInteger(userId) || userId <= 0)
        throw new Error('Invalid two-factor identity');
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (
        !user?.twoFactorEnabled ||
        !user.emailVerified ||
        user.isAnonymous ||
        user.isServiceAccount ||
        user.email !== resolved.email
      )
        throw new Error('Invalid two-factor identity');
      const challenge = await createMobileTwoFactorChallenge({
        codeChallenge: body.code_challenge,
        sessionToken: `2fa-cookie:${JSON.stringify({ name, value, identifier })}`,
        userId,
      });
      return result({ two_factor_required: true, challenge });
    }
    if (
      typeof data === 'object' &&
      data !== null &&
      'token' in data &&
      typeof data.token === 'string'
    )
      orphanToken = data.token;

    const session = signInResponse.parse(data);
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
    )
      throw new Error('Invalid password session');
    const code = await createMobileExchangeCode({
      codeChallenge: body.code_challenge,
      sessionToken: session.token,
      userId: session.user.id,
    });
    orphanToken = undefined;
    return result({ code });
  } catch (error) {
    if (orphanToken)
      await prisma.session.deleteMany({ where: { token: orphanToken } });
    if (error instanceof APIError && error.statusCode === 404)
      return result({ error: 'EMAIL_AUTH_UNAVAILABLE' }, 404);
    if (error instanceof APIError && error.statusCode === 429)
      return result({ error: 'RATE_LIMITED' }, 429, {
        'Retry-After': new Headers(error.headers).get('Retry-After') ?? '60',
      });
    log.warn('mobile_email_signin_unavailable');
    return result({ error: 'AUTH_UNAVAILABLE' }, 503);
  }
}
