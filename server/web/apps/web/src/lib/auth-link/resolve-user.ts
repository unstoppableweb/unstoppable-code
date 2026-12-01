import {
  getFreshSessionUser,
  hasSatisfiedTwoFactorGate,
} from '@/lib/account/auth-gate-service';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { getBearerTokenFromHeaders } from '@/lib/two-factor-session';

/**
 * Resolved result of authenticating an auth-link mint request. Either an
 * authenticated `userId` or a transport status + message the route serializes.
 */
export type ResolveAuthLinkUserResult =
  | { ok: true; userId: number }
  | { ok: false; status: 401 | 403 | 429; error: string };

/**
 * The one client-specific point of the auth-link flow: authenticate the mint
 * caller and resolve it to a `userId`, dispatching on the bearer token shape so
 * a single endpoint serves both desktop and mobile.
 *
 * - `csk_…` (desktop API key): validated via `getCurrentCanopyApiUser`
 *   (hash → `UserApiKey` → user, with the ACTIVE check built in). 2FA is
 *   satisfied by provenance — a `csk_` key is only ever issued to a
 *   2FA-cleared session. Service-account keys are refused: they are API-only
 *   automation principals that must never mint a browser session (and Better
 *   Auth's `session.create` hook would reject the mint anyway).
 * - otherwise (mobile Better Auth session bearer, or a web cookie session):
 *   validated via `getFreshSessionUser` AND gated by `hasSatisfiedTwoFactorGate`
 *   so a 2FA-enabled session must be genuinely 2FA-cleared to mint a link. The
 *   bearer path reads the `x-two-factor-verified` proof header the mobile client
 *   already sends.
 *
 * Both branches yield the same-identity guarantee: a caller can only mint a
 * session for its own account.
 */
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
