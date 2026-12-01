// The request-scoped session user memo `getCurrentSessionUser` reads, kept
// apart from session-user.ts so code that only binds or shares a scope (the
// web core's catalog loaders, CAN-5989) doesn't load the auth stack.

import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';

type SessionUserMemoResult =
  | { ok: false; response: Response }
  | { ok: true; user: CurrentAccountUser };

/**
 * Request-scoped memo for {@link getCurrentSessionUser}. Wrappers like
 * `cloudRoute` resolve the session user to build their gating context and then
 * the handler resolves it again for its own auth — the same Better Auth
 * session read plus the same org-including Prisma user query, twice per
 * request. Keyed on the `Request` object identity (the wrapper hands the very
 * same instance to the handler), so two calls within one request share one
 * resolution while distinct requests never can. Results are separated by
 * anonymous-access policy because a guest must remain denied by default even
 * if an opted-in cloud handler resolved the same request first. A WeakMap lets
 * entries die with the request. An authoritative `disableCookieCache` read
 * stays fresh and is neither served from nor written to the memo.
 */
export const sessionUserByRequest = new WeakMap<
  object,
  Map<boolean, Promise<SessionUserMemoResult>>
>();

/**
 * In-process requests built for one server render (the first-screen reads)
 * carry the same cookies; binding them to one scope lets them share a single
 * session resolution instead of reading the session once per request.
 */
export const sessionScopeByRequest = new WeakMap<Request, object>();

export function bindSessionScope(request: Request, scope: object): void {
  sessionScopeByRequest.set(request, scope);
}

/**
 * Binds a caller another credential already verified (a web core desktop key,
 * CAN-5989) to this request, so code that resolves the session user from it
 * gets that caller instead of looking for a cookie. Requests that share the
 * request's scope (`shareSessionScope`) share it too. An authoritative
 * `disableCookieCache` read never uses it.
 */
export function bindVerifiedSessionUser(
  request: Request,
  user: CurrentAccountUser,
): void {
  const scope = sessionScopeByRequest.get(request) ?? {};
  sessionScopeByRequest.set(request, scope);
  const verified = Promise.resolve<SessionUserMemoResult>({
    ok: true,
    user,
  });
  sessionUserByRequest.set(
    scope,
    new Map([
      [true, verified],
      [false, verified],
    ]),
  );
}

/** Lets a request built from `from` for the same caller share its session. */
export function shareSessionScope(from: Request, to: Request): void {
  const scope = sessionScopeByRequest.get(from);
  if (scope !== undefined) sessionScopeByRequest.set(to, scope);
}
