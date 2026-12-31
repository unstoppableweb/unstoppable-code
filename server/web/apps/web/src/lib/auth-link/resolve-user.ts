import {
  getFreshSessionUser,
  hasSatisfiedTwoFactorGate,
} from '@/lib/account/auth-gate-service';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { getBearerTokenFromHeaders } from '@/lib/two-factor-session';

export type ResolveAuthLinkUserResult =
  | { ok: true; userId: number }
  | { ok: false; status: 401 | 403 | 429; error: string };

export async function resolveAuthLinkUser(
  request: Request,
): Promise<ResolveAuthLinkUserResult> {
  const bearer = getBearerTokenFromHeaders(request);

  if (bearer?.startsWith('csk_')) {
    const apiAuth = await getCurrentCanopyApiUser(request);
    if (!apiAuth.ok) {
      return { ok: false, status: apiAuth.status, error: apiAuth.error };
    }
    if (apiAuth.user.isServiceAccount) {
      return {
        ok: false,
        status: 403,
        error: 'Service accounts cannot mint an auth link',
      };
    }
    return { ok: true, userId: apiAuth.user.id };
  }

  const user = await getFreshSessionUser(request);
  if (!user) {
    return { ok: false, status: 401, error: 'Authentication required' };
  }
  if (!hasSatisfiedTwoFactorGate({ requestOrHeaders: request, user })) {
    return {
      ok: false,
      status: 403,
      error: 'Two-factor authentication required',
    };
  }
  return { ok: true, userId: user.id };
}
