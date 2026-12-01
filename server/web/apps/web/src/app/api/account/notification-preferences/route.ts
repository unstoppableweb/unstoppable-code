import { parseAccountNotificationPreferencesPatch } from '@canopy/protocol/account-notifications';
import { accountRoute } from '@/lib/observability/api-route';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';
import {
  getNotificationPreferences,
  updateNotificationPreferences,
} from '@/lib/account/notification-preferences-service';

export const GET = accountRoute(
  'notification-preferences',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    return Response.json(await getNotificationPreferences(authResult.user));
  },
);

/** Partial: fields absent from the body keep their value. */
export const PATCH = accountRoute(
  'notification-preferences',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }

    let body: unknown;
    try {
      // Parsed here rather than with `request.json()` so the body is a plain
      // object of this realm, which the strict protocol parser requires.
      body = JSON.parse(await request.text());
    } catch {
      return jsonError(400, 'Request body must be valid JSON');
    }

    const patch = parseAccountNotificationPreferencesPatch(body);
    if (patch === null) {
      return jsonError(
        400,
        'Send pushEnabled or installUpdateEmailsEnabled as a boolean',
      );
    }

    return Response.json(
      await updateNotificationPreferences(authResult.user, patch),
    );
  },
);
