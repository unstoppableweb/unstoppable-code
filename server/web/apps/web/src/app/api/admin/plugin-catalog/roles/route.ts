import { adminRoute } from '@/lib/observability/api-route';
import { requireAdminApi } from '@/lib/admin/route-support';
import { PROFILE_ROLE_OPTIONS } from '@canopy/protocol/plugin-catalog';

export const dynamic = 'force-dynamic';

export const GET = adminRoute(
  'plugin-catalog/roles',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;

    return Response.json({ roles: PROFILE_ROLE_OPTIONS });
  },
);
