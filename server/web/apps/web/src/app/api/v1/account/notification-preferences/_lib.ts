import {
  getCurrentCanopyApiUser,
  isGuestPrincipal,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';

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
      { error: 'Log in to an account to change notification settings.' },
      { status: 403 },
    );
  }
  return authResult.user;
}
