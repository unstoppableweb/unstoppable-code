import {
  parseArtifactShareEmailPreference,
  type ArtifactShareEmailPreference,
} from '@canopy/protocol/account-notifications';
import {
  getArtifactShareEmailPreference,
  setArtifactShareEmailPreference,
} from '@/lib/account/notification-preferences-service';
import { v1Route } from '@/lib/observability/api-route';
import { parseJsonBody } from '@/lib/teams/route-support';
import { requireAccount } from '../_lib';

export const dynamic = 'force-dynamic';

// Desktop bearer-key surface for the "Artifacts shared with me" email
// preference. Shares the service with the session route
// `/api/account/notification-preferences/artifact-share-emails`. An older
// web deployment without this route answers 404, so the desktop hides the
// setting there.

export const GET = v1Route(
  'account/notification-preferences/artifact-share-emails',
  async (request: Request): Promise<Response> => {
    const user = await requireAccount(request);
    if (user instanceof Response) return user;
    const preference: ArtifactShareEmailPreference =
      await getArtifactShareEmailPreference(user);
    return Response.json(preference);
  },
);

export const PATCH = v1Route(
  'account/notification-preferences/artifact-share-emails',
  async (request: Request): Promise<Response> => {
    const user = await requireAccount(request);
    if (user instanceof Response) return user;

    const parsed = await parseJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const body = parseArtifactShareEmailPreference(parsed.body);
    if (body === null) {
      return Response.json(
        { error: 'Send enabled as a boolean' },
        { status: 400 },
      );
    }

    const preference: ArtifactShareEmailPreference =
      await setArtifactShareEmailPreference(user, body.enabled);
    return Response.json(preference);
  },
);
