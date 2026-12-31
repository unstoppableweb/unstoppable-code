import { parseArtifactShareEmailPreference } from '@canopy/protocol/account-notifications';
import { accountRoute } from '@/lib/observability/api-route';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';
import {
  getArtifactShareEmailPreference,
  setArtifactShareEmailPreference,
} from '@/lib/account/notification-preferences-service';

export const GET = accountRoute(
  'notification-preferences/artifact-share-emails',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    return Response.json(
      await getArtifactShareEmailPreference(authResult.user),
    );
  },
);

export const PATCH = accountRoute(
  'notification-preferences/artifact-share-emails',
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

    const preference = parseArtifactShareEmailPreference(body);
    if (preference === null) {
      return jsonError(400, 'Send enabled as a boolean');
    }

    return Response.json(
      await setArtifactShareEmailPreference(
        authResult.user,
        preference.enabled,
      ),
    );
  },
);
