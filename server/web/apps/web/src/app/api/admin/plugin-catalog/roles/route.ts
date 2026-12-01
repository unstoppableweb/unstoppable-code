import { adminRoute } from '@/lib/observability/api-route';
import { requireAdminApi } from '@/lib/admin/route-support';
import { PROFILE_ROLE_OPTIONS } from '@canopy/protocol/plugin-catalog';

export const dynamic = 'force-dynamic';

/**
 * The onboarding role vocabulary curated plugins target, served so admin
 * clients do not have to hardcode it.
 *
 * hub-web lives in a separate repository and cannot import `@canopy/protocol`,
 * so without this endpoint it would keep its own copy of the ids and labels —
 * a copy nothing could keep in step, where a role added here would silently
 * disappear from the targeting picker.
 *
 * Static data, but admin-gated like every other `/api/admin/**` route so the
 * surface stays uniform.
 */
export const GET = adminRoute(
  'plugin-catalog/roles',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;

    return Response.json({ roles: PROFILE_ROLE_OPTIONS });
  },
);
