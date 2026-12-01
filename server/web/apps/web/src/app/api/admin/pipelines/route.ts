import { adminRoute } from '@/lib/observability/api-route';
import {
  listPipelines,
  PipelineServiceError,
} from '@/lib/pipelines/pipeline-service';
import { requireAdminResourceApiUser } from '@/lib/admin/resource-route-support';

export const GET = adminRoute(
  'pipelines',
  async (request: Request): Promise<Response> => {
    const user = await requireAdminResourceApiUser(request);
    if (user instanceof Response) {
      return user;
    }

    try {
      return Response.json(
        await listPipelines(user, new URL(request.url).searchParams, 'admin'),
      );
    } catch (error) {
      if (error instanceof PipelineServiceError) {
        return Response.json(
          { error: error.message },
          { status: error.status },
        );
      }
      throw error;
    }
  },
);
