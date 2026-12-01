import { adminRoute } from '@/lib/observability/api-route';
import {
  parseAdminBody,
  requireHostedOperationsAdminApi,
} from '@/lib/admin/route-support';
import {
  adminCloudRunCancelBodySchema,
  adminCloudRunIdempotencyKeySchema,
} from '@/lib/admin/cloud-runs-schemas';
import { cancelAdminCloudRun } from '@/lib/admin/cloud-runs-service';
import {
  cloudRunAdminErrorResponse,
  cloudRunAdminJson,
} from '@/lib/admin/cloud-runs-route-support';
import { readIdempotencyKey } from '@/lib/billing/idempotency';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ operationId: string }>;
}

/**
 * Cancels a cloud run through the web core's cancel, recorded as an admin
 * action (CAN-6377). An `Idempotency-Key` makes a resend answer the same
 * cancel.
 */
export const POST = adminRoute(
  'cloud/runs/[operationId]/cancel',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireHostedOperationsAdminApi(request);
    if (!auth.ok) return auth.response;
    const { operationId } = await params;
    const rawKey = readIdempotencyKey(request);
    const key =
      rawKey === undefined
        ? undefined
        : adminCloudRunIdempotencyKeySchema.safeParse(rawKey).data;
    if (rawKey !== undefined && key === undefined)
      return Response.json(
        { error: 'Invalid idempotency key' },
        { status: 400 },
      );
    const parsed = await parseAdminBody(request, adminCloudRunCancelBodySchema);
    if (!parsed.ok) return parsed.response;
    try {
      return cloudRunAdminJson(
        await cancelAdminCloudRun(
          operationId,
          parsed.data,
          auth.principal,
          key,
        ),
      );
    } catch (error) {
      return cloudRunAdminErrorResponse(error);
    }
  },
);
