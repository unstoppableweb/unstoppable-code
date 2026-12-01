import { CANOPY_API_KEY_PREFIX, getBearerToken } from '@/lib/api-keys';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { getCurrentSessionUser } from '@/lib/session-user';
import { SpaceNotificationError, type NotificationPrincipal } from './service';

/**
 * Resolve the caller of a notification-space route. Three credentials reach
 * these routes: a desktop API key (`Bearer csk_…`), the mobile app's Better
 * Auth session bearer (`Bearer <session token>` plus its two-factor proof
 * header, accepted by the `bearer()` plugin), and the browser session cookie.
 *
 * Only a `csk_` bearer takes the API-key path, so an invalid key never falls
 * back to the session. Any other well-formed bearer goes to the session
 * lookup, which refuses anonymous users, service accounts, inactive accounts
 * and a missing two-factor proof exactly as the other session routes do.
 */
export async function notificationPrincipal(
  request: Request,
): Promise<NotificationPrincipal | Response> {
  if (request.headers.has('authorization')) {
    const token = getBearerToken(request);
    if (token !== null && !token.startsWith(CANOPY_API_KEY_PREFIX)) {
      const session = await getCurrentSessionUser(bearerOnlyRequest(request));
      return session.ok ? session.user : session.response;
    }
    const result = await getCurrentCanopyApiUser(request);
    if (!result.ok)
      return Response.json({ error: result.error }, { status: result.status });
    if (result.user.isAnonymous || result.user.isServiceAccount)
      return Response.json(
        { error: 'Authentication required' },
        { status: 401 },
      );
    return result.user;
  }
  const result = await getCurrentSessionUser(request);
  return result.ok ? result.user : result.response;
}

/**
 * The bearer alone must decide a bearer request. Better Auth's `bearer()`
 * plugin ignores a token it cannot verify and would let a cookie on the same
 * request authenticate instead, and the two-factor gate would accept that
 * cookie's proof. A header-only copy without the cookie (and without the
 * body, which the route still reads from the original) keeps an invalid
 * bearer a 401 and binds the two-factor check to the bearer's proof header.
 */
function bearerOnlyRequest(request: Request): Request {
  const headers = new Headers(request.headers);
  headers.delete('cookie');
  return new Request(request.url, { method: request.method, headers });
}
export async function notificationResponse(
  action: () => Promise<unknown>,
): Promise<Response> {
  try {
    return Response.json(await action());
  } catch (error) {
    if (error instanceof SpaceNotificationError)
      return Response.json(
        {
          error: error.message,
          ...(error.snapshot ? { policy: error.snapshot } : {}),
        },
        { status: error.status },
      );
    throw error;
  }
}
export function notificationCursor(raw: string | null): number | null {
  if (raw === null) return 0;
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value <= 2_147_483_647 ? value : null;
}
