import { annotateRequestError } from '@/lib/observability/request-context';
import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  DigestPreferencesError,
  getOrgDigestPreferences,
  updateOrgDigestPreferences,
} from '@/lib/digests/preferences-service';
import {
  parseDigestPreferencesPatch,
  requireDigestsEnabled,
} from '@/lib/digests/route-support';

type Context = { params: Promise<{ orgId: string }> };
async function handleError(error: unknown): Promise<Response> {
  if (error instanceof DigestPreferencesError) {
    return jsonError(error.status, error.message);
  }
  annotateRequestError(error);
  return jsonError(500, 'Failed to update digest preferences');
}
export const GET = accountRoute(
  'organizations/[orgId]/digest-preferences',
  async (request: Request, context: Context) => {
    const gated = await requireDigestsEnabled('org-digest-preferences');
    if (gated) return gated;
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await getOrgDigestPreferences(
          auth.user.id,
          (await context.params).orgId,
        ),
      );
    } catch (error) {
      return handleError(error);
    }
  },
);
export const PATCH = accountRoute(
  'organizations/[orgId]/digest-preferences',
  async (request: Request, context: Context) => {
    const gated = await requireDigestsEnabled('org-digest-preferences');
    if (gated) return gated;
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const parsed = await parseDigestPreferencesPatch(request);
    if (parsed instanceof Response) return parsed;
    try {
      return Response.json(
        await updateOrgDigestPreferences(
          auth.user.id,
          (await context.params).orgId,
          parsed,
        ),
      );
    } catch (error) {
      return handleError(error);
    }
  },
);
