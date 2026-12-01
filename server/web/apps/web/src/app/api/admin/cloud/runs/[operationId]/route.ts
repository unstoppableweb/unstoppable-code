import { adminRoute } from '@/lib/observability/api-route';
import { requireHostedOperationsAdminApi } from '@/lib/admin/route-support';
import { getAdminCloudRun } from '@/lib/admin/cloud-runs-service';
import {
  cloudRunAdminErrorResponse,
  cloudRunAdminJson,
} from '@/lib/admin/cloud-runs-route-support';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ operationId: string }>;
}

/** One cloud run, with its Core sandboxes, processes and context accounts (CAN-6377). */
export const GET = adminRoute(
  'cloud/runs/[operationId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireHostedOperationsAdminApi(request);
    if (!auth.ok) return auth.response;
    const { operationId } = await params;
    try {
      return cloudRunAdminJson(await getAdminCloudRun(operationId));
    } catch (error) {
      return cloudRunAdminErrorResponse(error);
    }
  },
);
