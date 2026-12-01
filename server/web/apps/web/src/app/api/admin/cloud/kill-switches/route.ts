import { adminRoute } from '@/lib/observability/api-route';
import { requireHostedOperationsAdminApi } from '@/lib/admin/route-support';
import { listAdminCloudRunKillSwitches } from '@/lib/admin/cloud-runs-service';
import { cloudRunAdminJson } from '@/lib/admin/cloud-runs-route-support';

export const dynamic = 'force-dynamic';

/** Every brand's kill switch for new cloud runs (CAN-6377). */
export const GET = adminRoute(
  'cloud/kill-switches',
  async (request: Request): Promise<Response> => {
    const auth = await requireHostedOperationsAdminApi(request);
    if (!auth.ok) return auth.response;
    return cloudRunAdminJson(await listAdminCloudRunKillSwitches());
  },
);
