import {
  getCurrentCanopyApiUser,
  isGuestPrincipal,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';

/**
 * Desktop bearer auth for the account notification preference resources.
 * Guests have no email address to send to, so they are refused (403).
 */
export async function requireAccount(
  request: Request,
): Promise<CurrentCanopyApiUser | Response> {
  const authResult = await getCurrentCanopyApiUser(request);
  if (!authResult.ok) {
    return Response.json(
      { error: authResult.error },
      { status: authResult.status },
    );
  }
  if (isGuestPrincipal(authResult.user)) {
    return Response.json(
      { error: 'Sign in to an account to change notification settings.' },
      { status: 403 },
    );
  }
  return authResult.user;
}
