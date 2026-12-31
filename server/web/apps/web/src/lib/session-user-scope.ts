import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';

type SessionUserMemoResult =
  | { ok: false; response: Response }
  | { ok: true; user: CurrentAccountUser };

export const sessionUserByRequest = new WeakMap<
  object,
  Map<boolean, Promise<SessionUserMemoResult>>
>();

export const sessionScopeByRequest = new WeakMap<Request, object>();

export function bindSessionScope(request: Request, scope: object): void {
  sessionScopeByRequest.set(request, scope);
}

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

export function shareSessionScope(from: Request, to: Request): void {
  const scope = sessionScopeByRequest.get(from);
  if (scope !== undefined) sessionScopeByRequest.set(to, scope);
}
