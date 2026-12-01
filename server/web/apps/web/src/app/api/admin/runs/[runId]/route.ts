import { adminRoute } from '@/lib/observability/api-route';
import {
  getSharedRunForViewer,
  serializeRunError,
} from '@/lib/runs/run-service';
import { requireAdminResourceApiUser } from '@/lib/admin/resource-route-support';

interface RouteContext {
  params: Promise<{ runId: string }>;
}

export const GET = adminRoute(
  'runs/[runId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const user = await requireAdminResourceApiUser(request);
    if (user instanceof Response) return user;
    const { runId } = await context.params;

    try {
      return Response.json(
        await getSharedRunForViewer(user, runId, process.env, 'admin'),
      );
    } catch (error) {
      const response = serializeRunError(error);
      if (response) return response;
      throw error;
    }
  },
);
