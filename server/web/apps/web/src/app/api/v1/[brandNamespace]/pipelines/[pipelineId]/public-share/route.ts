import { requireBrandForRoute } from '@/lib/brand';
import {
  getCurrentCanopyApiUser,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';
import {
  PipelineServiceError,
  publishPipelinePublicShare,
  revokePipelinePublicShare,
} from '@/lib/pipelines/pipeline-service';

interface PipelinePublicShareRouteContext {
  params: Promise<{ brandNamespace: string; pipelineId: string }>;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

async function handleAuthorized(
  request: Request,
  context: PipelinePublicShareRouteContext,
  action: (user: CurrentCanopyApiUser, pipelineId: string) => Promise<Response>,
): Promise<Response> {
  const brand = await requireBrandForRoute(request, context.params);
  if (brand instanceof Response) return brand;
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  const { pipelineId } = await context.params;
  try {
    return await action(auth.user, pipelineId);
  } catch (error) {
    if (error instanceof PipelineServiceError) {
      return jsonError(error.status, error.message);
    }
    throw error;
  }
}

export const POST = v1Route(
  '[brandNamespace]/pipelines/[pipelineId]/public-share',
  async (
    request: Request,
    context: PipelinePublicShareRouteContext,
  ): Promise<Response> =>
    handleAuthorized(request, context, async (user, pipelineId) =>
      Response.json({
        publicShare: await publishPipelinePublicShare(user, pipelineId),
      }),
    ),
);

export const DELETE = v1Route(
  '[brandNamespace]/pipelines/[pipelineId]/public-share',
  async (
    request: Request,
    context: PipelinePublicShareRouteContext,
  ): Promise<Response> =>
    handleAuthorized(request, context, async (user, pipelineId) => {
      await revokePipelinePublicShare(user, pipelineId);
      return new Response(null, { status: 204 });
    }),
);
