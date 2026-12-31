import { parseDecisionAlertsPreference } from '@canopy/protocol/account-notifications';
import { accountRoute } from '@/lib/observability/api-route';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';
import {
  getDecisionAlertsPreference,
  setDecisionAlertsPreference,
} from '@/lib/account/notification-preferences-service';

export const GET = accountRoute(
  'notification-preferences/decision-alerts',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    return Response.json(await getDecisionAlertsPreference(authResult.user));
  },
);

export const PATCH = accountRoute(
  'notification-preferences/decision-alerts',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }

    let body: unknown;
    try {
      body = JSON.parse(await request.text());
    } catch {
      return jsonError(400, 'Request body must be valid JSON');
    }

    const preference = parseDecisionAlertsPreference(body);
    if (preference === null) {
      return jsonError(400, 'Send enabled as a boolean');
    }

    return Response.json(
      await setDecisionAlertsPreference(authResult.user, preference.enabled),
    );
  },
);
