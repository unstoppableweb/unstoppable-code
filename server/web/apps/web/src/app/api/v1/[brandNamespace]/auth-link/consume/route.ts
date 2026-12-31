import { makeSignature } from 'better-auth/crypto';
import { requireBrandForRoute } from '@/lib/brand';
import { consumeAuthLinkCode } from '@/lib/auth-link/auth-link-service';
import { consumeAuthLinkRateLimit } from '@/lib/auth-link/rate-limit';
import { auth } from '@/lib/auth';
import { movedSessionMirrorSetCookies } from '@/lib/backend-api/session-scope';
import { CALLBACK_URL_PARAM, sanitizeCallbackURL } from '@/lib/callback-url';
import { loggerFor } from '@/lib/logger';
import { v1Route } from '@/lib/observability/api-route';
import { prisma } from '@/lib/prisma';
import { resolveTrustedClientIp } from '@/lib/client-ip';
import { getRequestOrigin } from '@/lib/request-origin';
import {
  buildTwoFactorProofCookies,
  createTwoFactorCookieValue,
  sessionScopeForCookieDomain,
} from '@/lib/two-factor-session';

const logger = loggerFor('auth-link-consume');

function redirect(location: string, setCookies: string[] = []): Response {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    Location: location,
  });
  for (const cookie of setCookies) {
    headers.append('Set-Cookie', cookie);
  }
  return new Response(null, { status: 303, headers });
}

function normalizeSameSite(value: unknown): 'Lax' | 'Strict' | 'None' {
  if (typeof value === 'string') {
    const lower = value.toLowerCase();
    if (lower === 'strict') return 'Strict';
    if (lower === 'none') return 'None';
  }
  return 'Lax';
}

interface AuthCookieAttributes {
  path?: string;
  domain?: string;
  httpOnly?: boolean;
  secure?: boolean;
  maxAge?: number;
  sameSite?: unknown;
}

interface AuthCookie {
  name: string;
  attributes: AuthCookieAttributes;
}

function serializeSessionCookie(
  name: string,
  value: string,
  attributes: AuthCookieAttributes,
): string {
  const parts = [`${name}=${value}`, `Path=${attributes.path ?? '/'}`];
  if (attributes.domain) {
    parts.push(`Domain=${attributes.domain}`);
  }
  if (attributes.httpOnly ?? true) {
    parts.push('HttpOnly');
  }
  parts.push(`SameSite=${normalizeSameSite(attributes.sameSite)}`);
  if (attributes.secure) {
    parts.push('Secure');
  }
  if (typeof attributes.maxAge === 'number') {
    parts.push(`Max-Age=${attributes.maxAge}`);
  }
  return parts.join('; ');
}

function previousSessionCookies(
  request: Request,
  cookies: { sessionData: AuthCookie; dontRememberToken: AuthCookie },
): string[] {
  const { sessionData, dontRememberToken } = cookies;
  const stale: AuthCookie[] = [sessionData, dontRememberToken];
  const chunkPrefix = `${sessionData.name}.`;
  for (const pair of (request.headers.get('cookie') ?? '').split(';')) {
    const name = pair.split('=', 1)[0]?.trim() ?? '';
    if (
      name.startsWith(chunkPrefix) &&
      /^\d+$/.test(name.slice(chunkPrefix.length))
    )
      stale.push({ name, attributes: sessionData.attributes });
  }
  return stale.map(({ name, attributes }) =>
    serializeSessionCookie(name, '', { ...attributes, maxAge: 0 }),
  );
}

export const GET = v1Route(
  '[brandNamespace]/auth-link/consume',
  async (
    request: Request,
    context: { params: Promise<{ brandNamespace: string }> },
  ): Promise<Response> => {
    const brand = await requireBrandForRoute(request, context.params);
    if (brand instanceof Response) return brand;

    const origin = await getRequestOrigin();

    const rateLimit = consumeAuthLinkRateLimit(request, 'consume');
    if (rateLimit.limited) {
      return new Response('Too many requests', {
        status: 429,
        headers: {
          'Retry-After': String(rateLimit.retryAfterSeconds),
          'Cache-Control': 'no-store',
        },
      });
    }

    const code = new URL(request.url).searchParams.get('code');
    const consumed = code ? await consumeAuthLinkCode(code) : null;
    if (!consumed) {
      return redirect(new URL('/login', origin).toString());
    }

    const redirectPath = sanitizeCallbackURL(consumed.redirectPath);

    try {
      const ctx = await auth.$context;
      const session = await ctx.internalAdapter.createSession(
        String(consumed.userId),
        false,
        {
          ipAddress: resolveTrustedClientIp(request) ?? '',
          userAgent: request.headers.get('user-agent') ?? '',
        },
      );
      const cookieValue = encodeURIComponent(
        `${session.token}.${await makeSignature(session.token, ctx.secret)}`,
      );
      const { sessionToken, sessionData, dontRememberToken } = ctx.authCookies;
      const hostCookies = [
        serializeSessionCookie(
          sessionToken.name,
          cookieValue,
          sessionToken.attributes,
        ),
        ...previousSessionCookies(request, ctx.authCookies),
      ];
      const parentCookies = sessionToken.attributes.domain
        ? []
        : movedSessionMirrorSetCookies(request.headers, hostCookies, {
            sessionToken: sessionToken.name,
            sessionData: sessionData.name,
            dontRememberToken: dontRememberToken.name,
          });
      const setCookies = [...hostCookies, ...parentCookies];

      const user = await prisma.user.findUnique({
        where: { id: consumed.userId },
        select: { twoFactorEnabled: true },
      });
      if (user?.twoFactorEnabled) {
        setCookies.push(
          ...buildTwoFactorProofCookies(request.headers, {
            sessionScope:
              parentCookies.length > 0
                ? 'parent'
                : sessionScopeForCookieDomain(sessionToken.attributes.domain),
            value: createTwoFactorCookieValue({
              userId: consumed.userId,
              sessionToken: cookieValue,
              trusted: false,
            }),
            trusted: false,
          }),
        );
      }

      const target = new URL(redirectPath, origin);
      return redirect(target.toString(), setCookies);
    } catch (error) {
      logger.error('Failed to mint session for auth-link code', { error });
      const login = new URL('/login', origin);
      login.searchParams.set(CALLBACK_URL_PARAM, redirectPath);
      return redirect(login.toString());
    }
  },
);
