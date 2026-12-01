import { v1Route } from '@/lib/observability/api-route';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { createSharedPlan, serializePlanError } from '@/lib/plans/plan-service';

interface PlansRouteContext {
  params: Promise<{ brandNamespace: string }>;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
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
      return jsonError(authResult.status, authResult.error);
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
