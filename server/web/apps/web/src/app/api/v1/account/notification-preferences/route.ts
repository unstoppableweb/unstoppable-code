import {
  parseAccountNotificationPreferencesPatch,
  type AccountNotificationPreferences,
} from '@canopy/protocol/account-notifications';
import {
  getNotificationPreferences,
  updateNotificationPreferences,
} from '@/lib/account/notification-preferences-service';
import {
  getCurrentCanopyApiUser,
  isGuestPrincipal,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';
import { parseJsonBody } from '@/lib/teams/route-support';

export const dynamic = 'force-dynamic';

// Desktop bearer-key surface for account notification preferences. Shares the
// service with the session route `/api/account/notification-preferences`.
// Guests have no email address to send to, so they are refused.

async function requireAccount(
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

export const GET = v1Route(
  'account/notification-preferences',
  async (request: Request): Promise<Response> => {
    const user = await requireAccount(request);
    if (user instanceof Response) return user;
    const preferences: AccountNotificationPreferences =
      await getNotificationPreferences(user);
    return Response.json(preferences);
  },
);

/** Partial: fields absent from the body keep their value. */
export const PATCH = v1Route(
  'account/notification-preferences',
  async (request: Request): Promise<Response> => {
    const user = await requireAccount(request);
    if (user instanceof Response) return user;

    const parsed = await parseJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const patch = parseAccountNotificationPreferencesPatch(parsed.body);
    if (patch === null) {
      return Response.json(
        {
          error: 'Send pushEnabled or installUpdateEmailsEnabled as a boolean',
        },
        { status: 400 },
      );
    }

    const preferences: AccountNotificationPreferences =
      await updateNotificationPreferences(user, patch);
    return Response.json(preferences);
  },
);
