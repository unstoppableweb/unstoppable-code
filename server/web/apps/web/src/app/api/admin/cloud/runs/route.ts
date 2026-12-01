import { adminRoute } from '@/lib/observability/api-route';
import { requireHostedOperationsAdminApi } from '@/lib/admin/route-support';
import { adminCloudRunListQuerySchema } from '@/lib/admin/cloud-runs-schemas';
import { listAdminCloudRuns } from '@/lib/admin/cloud-runs-service';
import {
  cloudRunAdminErrorResponse,
  cloudRunAdminJson,
} from '@/lib/admin/cloud-runs-route-support';

export const dynamic = 'force-dynamic';

/** Cloud runs across every account, narrowed by person, organization, pipeline and status (CAN-6377). */
export const GET = adminRoute(
  'cloud/runs',
  async (request: Request): Promise<Response> => {
    const auth = await requireHostedOperationsAdminApi(request);
    if (!auth.ok) return auth.response;
    const query = adminCloudRunListQuerySchema.safeParse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    if (!query.success)
      return Response.json(
        {
          error: `Invalid query: ${query.error.issues
            .map(
              (issue) =>
                `${issue.path.join('.') || '(root)'}: ${issue.message}`,
            )
            .join('; ')}`,
        },
        { status: 400 },
      );
    try {
      return cloudRunAdminJson(await listAdminCloudRuns(query.data));
    } catch (error) {
      return cloudRunAdminErrorResponse(error);
    }
  },
);
