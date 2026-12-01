import { v1Route } from '@/lib/observability/api-route';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import {
  deleteSharedPlan,
  getSharedPlan,
  serializePlanError,
  updateSharedPlan,
} from '@/lib/plans/plan-service';

interface PlanRouteContext {
  params: Promise<{ brandNamespace: string; planId: string }>;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export const GET = v1Route(
  '[brandNamespace]/plans/[planId]',
  async (request: Request, { params }: PlanRouteContext): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const { planId } = await params;
    try {
      return Response.json(await getSharedPlan(authResult.user, planId));
    } catch (error) {
      const response = serializePlanError(error);
      if (response) return response;
      throw error;
    }
  },
);

export const PUT = v1Route(
  '[brandNamespace]/plans/[planId]',
  async (request: Request, { params }: PlanRouteContext): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const { planId } = await params;
    try {
      return Response.json(
        await updateSharedPlan(authResult.user, planId, await request.text()),
      );
    } catch (error) {
      const response = serializePlanError(error);
      if (response) return response;
      throw error;
    }
  },
);

/**
 * Stop sharing (hard-delete) a plan (CAN-5904). Like GET and PUT, and unlike
 * the run DELETE, the `[planId]` segment is the shared plan's `externalId`,
 * which the desktop stores as the share's `remoteId`. Creator-only; missing
 * and someone else's plans answer the same 404. No revision precondition, so
 * a stale desktop revision never blocks an unshare.
 */
export const DELETE = v1Route(
  '[brandNamespace]/plans/[planId]',
  async (request: Request, { params }: PlanRouteContext): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const { planId } = await params;
    try {
      return Response.json(await deleteSharedPlan(authResult.user, planId));
    } catch (error) {
      const response = serializePlanError(error);
      if (response) return response;
      throw error;
    }
  },
);
