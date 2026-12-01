import { adminRoute } from '@/lib/observability/api-route';
import {
  parseAdminBody,
  requireHostedOperationsAdminApi,
} from '@/lib/admin/route-support';
import { adminCloudRunKillSwitchBodySchema } from '@/lib/admin/cloud-runs-schemas';
import { setAdminCloudRunKillSwitch } from '@/lib/admin/cloud-runs-service';
import {
  cloudRunAdminErrorResponse,
  cloudRunAdminJson,
} from '@/lib/admin/cloud-runs-route-support';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ brandId: string }>;
}

/**
 * Engages or releases a brand's kill switch (CAN-6377): while engaged, the
 * web core refuses new cloud runs and replays for the brand.
 */
export const PUT = adminRoute(
  'cloud/kill-switches/[brandId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireHostedOperationsAdminApi(request);
    if (!auth.ok) return auth.response;
    const { brandId } = await params;
    const parsed = await parseAdminBody(
      request,
      adminCloudRunKillSwitchBodySchema,
    );
    if (!parsed.ok) return parsed.response;
    try {
      return cloudRunAdminJson(
        await setAdminCloudRunKillSwitch(brandId, parsed.data, auth.principal),
      );
    } catch (error) {
      return cloudRunAdminErrorResponse(error);
    }
  },
);
