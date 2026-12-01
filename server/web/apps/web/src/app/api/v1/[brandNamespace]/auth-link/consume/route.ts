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

/**
 * Serialize a Better Auth session cookie from the framework's own configured
 * attributes (`ctx.authCookies.sessionToken`), so name/prefix/secure/sameSite
 * always match what `auth.api.getSession` reads back. `value` is written as
 * given: callers pass the URI-encoded signed token, as `setSessionCookie`
 * writes it.
 */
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

/**
 * `Set-Cookie` values that expire what a session the browser already had
 * leaves behind. Better Auth's `getSession` answers from the signed
 * `session_data` cookie cache without checking it belongs to the session
 * cookie, so a browser signed in to another account would keep resolving as
 * that account until the cache expired. The cache may be split into
 * `<name>.<n>` chunks; each one the request carries is expired too, as is the
 * old session's "don't remember me" marker (the session minted here is
 * remembered).
 */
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

/**
 * Redeem an auth-link code, mint a real Better Auth session for the owning user,
 * set the session cookie, and `303`-redirect to the destination — already signed
 * in, replacing any session the browser had for another account (see
 * {@link previousSessionCookies}). Fully client-agnostic (identical for desktop
 * and mobile): the code carries only `{ userId, redirectPath }`.
 *
 * Failure is graceful and fails closed to `/login`:
 * - invalid/expired/replayed code → `/login` (no destination is known).
 * - code redeemed but session mint failed → `/login?callbackURL=<destination>`
 *   so the user still lands on the right page after signing in manually.
 *
 * ACCEPTED RISK — login CSRF / session fixation: this is an unauthenticated GET
 * with no CSRF token that mints a session cookie for the code's owner. An
 * attacker who mints a code for their OWN account and phishes a victim into
 * opening this URL within the {@link AUTH_LINK_CODE_TTL_MS} window would sign
 * the victim's browser into the attacker's account. This is the inherent
 * magic-link tradeoff (same as the existing OAuth one-time-code flow) and is
 * bounded by: single-use redemption, the short TTL, a same-origin-only
 * destination, and the link normally never leaving the owner's own machine.
 * See the `AuthLinkCode` model comment for the full rationale.
 *
 * The session is minted through Better Auth's internal adapter
 * (`ctx.internalAdapter.createSession`) with a signed cookie replicated from
 * `ctx.authCookies.sessionToken` — verified against better-auth as bundled at
 * the time of writing. If a better-auth upgrade changes that internal shape the
 * route-level tests in `__tests__/route.test.ts` (mint → consume →
 * `getSession`) are the guard that catches the regression.
 */
export const GET = v1Route(
  '[brandNamespace]/auth-link/consume',
  async (
    request: Request,
    context: { params: Promise<{ brandNamespace: string }> },
  ): Promise<Response> => {
    // Validate the brand namespace / host pairing up front, symmetric with the
    // mint route and every other `[brandNamespace]` route, before consuming the
    // single-use code. A brand/host mismatch is a hard error, not a normal user
    // path, so it short-circuits ahead of the fail-closed `/login` fallbacks.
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
      // Invalid/expired/replayed: the destination is unknown, so bounce to a
      // clean `/login`. The user signs in and reaches the app from there.
      return redirect(new URL('/login', origin).toString());
    }

    const redirectPath = sanitizeCallbackURL(consumed.redirectPath);

    try {
      const ctx = await auth.$context;
      // Better Auth types user ids as strings at its API layer (the `serial`
      // database adapter coerces back to the integer FK), exactly as its own
      // plugins pass `user.id` to `createSession`.
      //
      // `createSession` derives `ipAddress`/`userAgent` from Better Auth's
      // endpoint AsyncLocalStorage context, which is only populated inside the
      // `/api/auth/*` handler — not for a direct `internalAdapter` call from a
      // custom route. Pass them explicitly (`override`, spread after the
      // defaults) from the redeeming request so the minted session row carries
      // the same provenance as every other sign-in path instead of empty
      // strings.
      const session = await ctx.internalAdapter.createSession(
        String(consumed.userId),
        false,
        {
          ipAddress: resolveTrustedClientIp(request) ?? '',
          userAgent: request.headers.get('user-agent') ?? '',
        },
      );
      // The session cookie is a SIGNED cookie — the value is `token.<hmac>`,
      // not the bare token — so replicate exactly what `setSessionCookie` does
      // (better-auth `makeSignature`, same secret, URI-encoded like better-call's
      // `signCookieValue`) or `getSession` would reject it. The base64
      // signature carries `+`, `/` and `=`, so an unencoded copy would differ
      // from the one a later Better Auth refresh writes. The 2FA proof and the
      // scope marker bind to this encoded value: the gates read the raw
      // session cookie value as its "session token".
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
      // The session is minted outside Better Auth's endpoint pipeline, so
      // `brandSessionScopeMirrorPlugin` never sees it: for a browser whose
      // session the proxy moved, write the same parent-domain copies here, or
      // the moved copy, which the browser sends first, keeps winning.
      const parentCookies = sessionToken.attributes.domain
        ? []
        : movedSessionMirrorSetCookies(request.headers, hostCookies, {
            sessionToken: sessionToken.name,
            sessionData: sessionData.name,
            dontRememberToken: dontRememberToken.name,
          });
      const setCookies = [...hostCookies, ...parentCookies];

      // Full login incl. 2FA proof, mirroring the mobile flow: the mint side
      // already established a 2FA-cleared identity, so for a 2FA-enabled user we
      // also set the proof cookie so `hasSatisfiedTwoFactorGate` passes on the
      // minted web session instead of bouncing them to a second-factor prompt.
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

      // Carry the path's own query string through intact.
      const target = new URL(redirectPath, origin);
      return redirect(target.toString(), setCookies);
    } catch (error) {
      // The code is already consumed at this point (fail closed). Preserve the
      // destination through a manual `/login` so the CTA is not fully lost.
      logger.error('Failed to mint session for auth-link code', { error });
      const login = new URL('/login', origin);
      login.searchParams.set(CALLBACK_URL_PARAM, redirectPath);
      return redirect(login.toString());
    }
  },
);
