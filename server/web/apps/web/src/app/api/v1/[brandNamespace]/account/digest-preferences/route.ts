import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import {
  getUserDigestPreferences,
  updateUserDigestPreferences,
} from '@/lib/digests/preferences-service';
import {
  parseDigestPreferencesPatch,
  requireDigestsEnabled,
} from '@/lib/digests/route-support';
import { v1Route } from '@/lib/observability/api-route';

type Context = { params: Promise<{ brandNamespace: string }> };
async function authorize(request: Request, context: Context) {
  const brand = await requireBrandForRoute(request, context.params);
  if (brand instanceof Response) return brand;
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok)
    return Response.json({ error: auth.error }, { status: auth.status });
  return auth.user;
}
export const GET = v1Route(
  '[brandNamespace]/account/digest-preferences',
  async (request: Request, context: Context) => {
    const gated = await requireDigestsEnabled('desktop-digest-preferences');
    if (gated) return gated;
    const user = await authorize(request, context);
    if (user instanceof Response) return user;
    return Response.json(await getUserDigestPreferences(user.id));
  },
);
export const PATCH = v1Route(
  '[brandNamespace]/account/digest-preferences',
  async (request: Request, context: Context) => {
    const gated = await requireDigestsEnabled('desktop-digest-preferences');
    if (gated) return gated;
    const user = await authorize(request, context);
    if (user instanceof Response) return user;
    const parsed = await parseDigestPreferencesPatch(request);
    if (parsed instanceof Response) return parsed;
    return Response.json(await updateUserDigestPreferences(user.id, parsed));
  },
);
