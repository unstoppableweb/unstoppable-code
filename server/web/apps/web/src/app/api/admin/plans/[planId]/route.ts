import { adminRoute } from '@/lib/observability/api-route';
import {
  getSharedPlan,
  serializePlanError,
  updateSharedPlan,
} from '@/lib/plans/plan-service';
import { requireAdminResourceApiUser } from '@/lib/admin/resource-route-support';

interface RouteContext {
  params: Promise<{ planId: string }>;
}

export const GET = adminRoute(
  'plans/[planId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const user = await requireAdminResourceApiUser(request);
    if (user instanceof Response) return user;
    const { planId } = await context.params;

    try {
      return Response.json(await getSharedPlan(user, planId, 'admin'));
    } catch (error) {
      const response = serializePlanError(error);
      if (response) return response;
      throw error;
    }
  },
);

export const PUT = adminRoute(
  'plans/[planId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const user = await requireAdminResourceApiUser(request);
    if (user instanceof Response) return user;
    const { planId } = await context.params;

    try {
      return Response.json(
        await updateSharedPlan(user, planId, await request.text(), 'admin'),
      );
    } catch (error) {
      const response = serializePlanError(error);
      if (response) return response;
      throw error;
    }
  },
);
