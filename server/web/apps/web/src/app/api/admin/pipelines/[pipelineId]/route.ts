import { adminRoute } from '@/lib/observability/api-route';
import {
  deletePipeline,
  getPipelineDetail,
  PipelineServiceError,
  updatePipeline,
} from '@/lib/pipelines/pipeline-service';
import { PipelineParseError } from '@/lib/pipelines/pipeline-parser';
import { requireAdminResourceApiUser } from '@/lib/admin/resource-route-support';
import { readPipelineRequestText } from '@/lib/pipelines/pipeline-request';

interface RouteContext {
  params: Promise<{ pipelineId: string }>;
}

function serializeError(error: unknown): Response | null {
  if (error instanceof PipelineServiceError) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof PipelineParseError) {
    return Response.json({ error: error.message }, { status: 400 });
  }
  return null;
}

export const GET = adminRoute(
  'pipelines/[pipelineId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const user = await requireAdminResourceApiUser(request);
    if (user instanceof Response) return user;
    const { pipelineId } = await context.params;

    try {
      return Response.json(await getPipelineDetail(user, pipelineId, 'admin'));
    } catch (error) {
      const response = serializeError(error);
      if (response) return response;
      throw error;
    }
  },
);

async function update(
  request: Request,
  context: RouteContext,
): Promise<Response> {
  const user = await requireAdminResourceApiUser(request);
  if (user instanceof Response) return user;
  const { pipelineId } = await context.params;
  const bodyText = await readPipelineRequestText(request);
  if (bodyText instanceof Response) return bodyText;

  try {
    return Response.json(
      await updatePipeline(user, pipelineId, bodyText, 'admin'),
    );
  } catch (error) {
    const response = serializeError(error);
    if (response) return response;
    throw error;
  }
}

export const PUT = adminRoute('pipelines/[pipelineId]', update);
export const PATCH = adminRoute('pipelines/[pipelineId]', update);

export const DELETE = adminRoute(
  'pipelines/[pipelineId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const user = await requireAdminResourceApiUser(request);
    if (user instanceof Response) return user;
    const { pipelineId } = await context.params;

    try {
      await deletePipeline(user, pipelineId, 'admin');
      return new Response(null, { status: 204 });
    } catch (error) {
      const response = serializeError(error);
      if (response) return response;
      throw error;
    }
  },
);
