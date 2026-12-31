import {
  parseAccountNotificationPreferencesPatch,
  type AccountNotificationPreferences,
} from '@canopy/protocol/account-notifications';
import {
  getNotificationPreferences,
  updateNotificationPreferences,
} from '@/lib/account/notification-preferences-service';
import { v1Route } from '@/lib/observability/api-route';
import { parseJsonBody } from '@/lib/teams/route-support';
import { requireAccount } from './_lib';

export const dynamic = 'force-dynamic';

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
