import { AUTH_GATE_ERRORS } from '@/lib/account-api-contracts';
import {
  getFreshSessionUser,
  hasSatisfiedTwoFactorGate,
  type CurrentAccountUser,
} from '@/lib/account/auth-gate-service';
import type { UserModel } from '../../generated/models/User';

type CurrentSessionUser = CurrentAccountUser;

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
  disableRefresh?: boolean;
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
  if (memoized) return scope ? memoized.then(withOwnRefusal) : memoized;
  const pending = resolveCurrentSessionUser(request, options);
  if (!resultsByAnonymousPolicy) {
    resultsByAnonymousPolicy = new Map();
    sessionUserByRequest.set(memoKey, resultsByAnonymousPolicy);
  }
  resultsByAnonymousPolicy.set(allowAnonymous, pending);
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

export async function getCurrentBrowserSessionRowId(
  request: Request,
  expectedUserId: number,
): Promise<number | null> {
  const { auth } = await import('@/lib/auth');
  const browserHeaders = new Headers(request.headers);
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
