import 'server-only';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

export type PhoneSessionRefusal =
  | { readonly reason: 'bearer_required'; readonly status: 401 }
  | { readonly reason: 'invalid_session'; readonly status: number }
  | { readonly reason: 'anonymous'; readonly status: 403 };

export async function phoneSessionUser(
  request: Request,
): Promise<
  | { readonly ok: true; readonly user: CurrentAccountUser }
  | ({ readonly ok: false } & PhoneSessionRefusal)
> {
  const headers = new Headers(request.headers);
  if (!/^Bearer \S+$/i.test(headers.get('authorization') ?? ''))
    return { ok: false, reason: 'bearer_required', status: 401 };
  headers.delete('cookie');
  const result = await getCurrentSessionUser(
    new Request(request.url, { headers }),
    { disableCookieCache: true, allowAnonymous: true },
  );
  if (!result.ok)
    return {
      ok: false,
      reason: 'invalid_session',
      status: result.response.status,
    };
  if (result.user.isAnonymous)
    return { ok: false, reason: 'anonymous', status: 403 };
  return { ok: true, user: result.user };
}

export async function requirePhoneSessionUser(
  request: Request,
): Promise<CurrentAccountUser | Response> {
  const result = await phoneSessionUser(request);
  if (result.ok) return result.user;
  switch (result.reason) {
    case 'bearer_required':
      return jsonError(result.status, 'A session bearer is required.');
    case 'invalid_session':
      return jsonError(result.status, 'Unauthorized');
    case 'anonymous':
      return jsonError(result.status, 'Log in with a personal account.');
  }
}
