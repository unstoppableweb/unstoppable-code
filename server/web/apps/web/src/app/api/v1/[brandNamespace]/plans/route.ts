import { v1Route } from '@/lib/observability/api-route';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { canopyApiRefusal } from '@/lib/canopy-api-refusal';
import { requireBrandForRoute } from '@/lib/brand';
import { createSharedPlan, serializePlanError } from '@/lib/plans/plan-service';

interface PlansRouteContext {
  params: Promise<{ brandNamespace: string }>;
}

export const POST = v1Route(
  '[brandNamespace]/plans',
  async (
    request: Request,
    { params }: PlansRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return canopyApiRefusal(authResult);
    }

    try {
      return Response.json(
        await createSharedPlan(authResult.user, await request.text()),
        { status: 201 },
      );
    } catch (error) {
      const response = serializePlanError(error);
      if (response) return response;
      throw error;
    }
  },
);
