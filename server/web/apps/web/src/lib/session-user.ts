import { AUTH_GATE_ERRORS } from '@/lib/account-api-contracts';
import {
  getFreshSessionUser,
  hasSatisfiedTwoFactorGate,
  type CurrentAccountUser,
} from '@/lib/account/auth-gate-service';
import type { UserModel } from '../../generated/models/User';

type CurrentSessionUser = CurrentAccountUser;

/**
 * Why {@link getCurrentSessionUser} refused a request, for a caller that
 * answers with a page of its own instead of the JSON `response`.
 */
export type SessionUserRefusal = 'signed_out' | 'inactive' | 'two_factor';

type SessionUserFailure = {
  ok: false;
  response: Response;
  readonly reason?: SessionUserRefusal;
};

export type CurrentSessionUserResult =
  | SessionUserFailure
  | { ok: true; user: CurrentSessionUser };

export type CurrentSessionUserAllowPendingResult =
  | SessionUserFailure
  | { ok: true; user: UserModel };

export function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export interface CurrentSessionUserOptions {
  disableCookieCache?: boolean;
  /** Read the session without extending its expiry, for a background recheck. */
  disableRefresh?: boolean;
  /**
   * Opt in to browser guest (anonymous) sessions. **Defaults to `false`, and
   * that default is the guardrail**: a guest is a real ACTIVE `User` with a
   * real Better Auth session, so without an explicit default-deny every
   * session-gated route in the app would have admitted one the day the
   * `anonymous` plugin was registered. The cloud chat surface
   * (`/api/cloud/*`, the `cloudRoute` family) and its personal credit balance
   * read/stream (`/api/account/billing/credits` and `/stream`) opt in.
   */
  allowAnonymous?: boolean;
}

import {
  sessionScopeByRequest,
  sessionUserByRequest,
} from '@/lib/session-user-scope';

export {
  bindSessionScope,
  bindVerifiedSessionUser,
  shareSessionScope,
} from '@/lib/session-user-scope';

export async function getCurrentSessionUser(
  request: Request,
  options?: CurrentSessionUserOptions,
): Promise<CurrentSessionUserResult> {
  if (options?.disableCookieCache) {
    return resolveCurrentSessionUser(request, options);
  }
  const allowAnonymous = options?.allowAnonymous === true;
  const scope = sessionScopeByRequest.get(request);
  const memoKey = scope ?? request;
  let resultsByAnonymousPolicy = sessionUserByRequest.get(memoKey);
  const memoized = resultsByAnonymousPolicy?.get(allowAnonymous);
  // Requests sharing a scope each answer with the refusal, so each gets its
  // own copy of it: a response body can be read once.
  if (memoized) return scope ? memoized.then(withOwnRefusal) : memoized;
  const pending = resolveCurrentSessionUser(request, options);
  if (!resultsByAnonymousPolicy) {
    resultsByAnonymousPolicy = new Map();
    sessionUserByRequest.set(memoKey, resultsByAnonymousPolicy);
  }
  resultsByAnonymousPolicy.set(allowAnonymous, pending);
  // A rejected resolution (a transient DB/auth failure) must not be pinned to
  // the request: the wrapper rethrows it, and any later look at the same
  // request deserves a fresh attempt rather than the replayed rejection.
  void pending.catch(() => {
    if (resultsByAnonymousPolicy.get(allowAnonymous) === pending) {
      resultsByAnonymousPolicy.delete(allowAnonymous);
      if (resultsByAnonymousPolicy.size === 0) {
        sessionUserByRequest.delete(memoKey);
      }
    }
  });
  return scope ? pending.then(withOwnRefusal) : pending;
}

/** Resolve the authenticated browser cookie to its authoritative Session row. */
export async function getCurrentBrowserSessionRowId(
  request: Request,
  expectedUserId: number,
): Promise<number | null> {
  // Better Auth signs the browser cookie as `session.token.signature`; that
  // value is not the raw token stored in the Session table. Let Better Auth
  // verify the cookie and return the raw database token instead of parsing it.
  const { auth } = await import('@/lib/auth');
  const browserHeaders = new Headers(request.headers);
  // Bearer auth is enabled for mobile APIs, but browser decisions must be
  // bound to the cookie session whose 2FA gate was checked above.
  browserHeaders.delete('authorization');
  const authenticatedSession = await auth.api.getSession({
    headers: browserHeaders,
    query: { disableCookieCache: true },
  });
  const token = authenticatedSession?.session.token;
  if (!token) return null;

  const { prisma } = await import('@/lib/prisma');
  const session = await prisma.session.findUnique({
    where: { token },
    select: { id: true, userId: true, expiresAt: true },
  });
  if (
    session === null ||
    session.userId !== expectedUserId ||
    session.expiresAt <= new Date()
  ) {
    return null;
  }
  return session.id;
}

function withOwnRefusal(
  result: CurrentSessionUserResult,
): CurrentSessionUserResult {
  return result.ok ? result : { ...result, response: result.response.clone() };
}

async function resolveCurrentSessionUser(
  request: Request,
  options?: CurrentSessionUserOptions,
): Promise<CurrentSessionUserResult> {
  const user = options
    ? await getFreshSessionUser(request, options)
    : await getFreshSessionUser(request);

  if (!user) {
    return {
      ok: false as const,
      response: jsonError(401, AUTH_GATE_ERRORS.unauthorized),
      reason: 'signed_out',
    };
  }

  // 401, not 403: off an explicitly opted-in surface a guest is indistinguishable
  // from signed-out in every way that matters to the caller, and 401 is what routes
  // the client to sign-in (which is exactly the upgrade path a guest needs)
  // instead of surfacing a dead-end "account is not active" error. It also
  // keeps the response identical to the no-session case, so the endpoint does
  // not confirm that a guest session exists.
  if (user.isAnonymous && options?.allowAnonymous !== true) {
    return {
      ok: false as const,
      response: jsonError(401, AUTH_GATE_ERRORS.unauthorized),
      reason: 'signed_out',
    };
  }

  if (user.status !== 'ACTIVE') {
    return {
      ok: false as const,
      response: jsonError(403, AUTH_GATE_ERRORS.inactive),
      reason: 'inactive',
    };
  }

  if (!hasSatisfiedTwoFactorGate({ requestOrHeaders: request, user })) {
    return {
      ok: false as const,
      response: jsonError(403, AUTH_GATE_ERRORS.twoFactorRequired),
      reason: 'two_factor',
    };
  }

  return {
    ok: true as const,
    user,
  };
}

/**
 * Session lookup for flows that PENDING users must be able to reach, such as
 * invite redemption. Rejects only a missing session (401) and INACTIVE users
 * (403); PENDING and ACTIVE users pass through with their fresh DB status.
 */
export async function getCurrentSessionUserAllowPending(
  request: Request,
): Promise<CurrentSessionUserAllowPendingResult> {
  const { auth } = await import('@/lib/auth');
  const { prisma } = await import('@/lib/prisma');
  const session = await auth.api.getSession({
    headers: request.headers,
  });

  if (!session?.user?.email) {
    return { ok: false as const, response: jsonError(401, 'Unauthorized') };
  }

  const user = await prisma.user.findUnique({
    where: { email: session.user.email },
  });

  if (!user) {
    return { ok: false as const, response: jsonError(401, 'Unauthorized') };
  }

  if (user.isServiceAccount) {
    return { ok: false as const, response: jsonError(401, 'Unauthorized') };
  }

  // No `allowAnonymous` opt-in here on purpose: the flows this serves (invite
  // redemption) are account-establishing actions a throwaway guest must never
  // perform. A guest that wants an invite signs in first, which merges its
  // state into the real account anyway.
  if (user.isAnonymous) {
    return { ok: false as const, response: jsonError(401, 'Unauthorized') };
  }

  if (user.status === 'INACTIVE') {
    return {
      ok: false as const,
      response: jsonError(403, 'User account is not active'),
    };
  }

  return { ok: true as const, user };
}
