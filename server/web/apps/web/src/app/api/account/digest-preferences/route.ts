import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser } from '@/lib/session-user';
import {
  getUserDigestPreferences,
  updateUserDigestPreferences,
} from '@/lib/digests/preferences-service';
import {
  parseDigestPreferencesPatch,
  requireDigestsEnabled,
} from '@/lib/digests/route-support';

export const GET = accountRoute(
  'digest-preferences',
  async (request: Request) => {
    const gated = await requireDigestsEnabled('digest-preferences');
    if (gated) return gated;
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    return Response.json(await getUserDigestPreferences(auth.user.id));
  },
);

export const PATCH = accountRoute(
  'digest-preferences',
  async (request: Request) => {
    const gated = await requireDigestsEnabled('digest-preferences');
    if (gated) return gated;
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const parsed = await parseDigestPreferencesPatch(request);
    if (parsed instanceof Response) return parsed;
    return Response.json(
      await updateUserDigestPreferences(auth.user.id, parsed),
    );
  },
);
