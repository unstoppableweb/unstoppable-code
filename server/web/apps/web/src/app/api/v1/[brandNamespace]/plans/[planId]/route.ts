import { planCommentPage } from '@/lib/plans/plan-comment-page';
import { v1Route } from '@/lib/observability/api-route';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { canopyApiRefusal } from '@/lib/canopy-api-refusal';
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

export const GET = v1Route(
  '[brandNamespace]/plans/[planId]',
  async (request: Request, { params }: PlanRouteContext): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return canopyApiRefusal(authResult);
    }

    const { planId } = await params;
    try {
      const plan = await getSharedPlan(authResult.user, planId);
      const query = new URL(request.url).searchParams;
      return Response.json(
        query.get('view') === 'comments'
          ? planCommentPage(plan.commentThreads, query.get('cursor'))
          : plan,
      );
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
      return canopyApiRefusal(authResult);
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

export const DELETE = v1Route(
  '[brandNamespace]/plans/[planId]',
  async (request: Request, { params }: PlanRouteContext): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return canopyApiRefusal(authResult);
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
