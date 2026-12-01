import { adminRoute } from '@/lib/observability/api-route';
import {
  getApprovedPlanForViewer,
  serializePlanError,
} from '@/lib/plans/plan-service';
import { requireAdminResourceApiUser } from '@/lib/admin/resource-route-support';

interface RouteContext {
  params: Promise<{ planId: string }>;
}

export const GET = adminRoute(
  'approved-plans/[planId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const user = await requireAdminResourceApiUser(request);
    if (user instanceof Response) return user;
    const { planId } = await context.params;

    try {
      return Response.json(
        await getApprovedPlanForViewer(user, planId, process.env, 'admin'),
      );
    } catch (error) {
      const response = serializePlanError(error);
      if (response) return response;
      throw error;
    }
  },
);
