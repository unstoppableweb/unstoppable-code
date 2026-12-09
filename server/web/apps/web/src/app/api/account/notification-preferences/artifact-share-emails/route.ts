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

// The "Artifacts shared with me" email preference, its own resource so the
// combined `/api/account/notification-preferences` response keeps exactly two
// fields. Authentication comes first, so a signed-out caller gets 401.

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
      // Parsed here rather than with `request.json()` so the body is a plain
      // object of this realm, which the strict protocol parser requires.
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
