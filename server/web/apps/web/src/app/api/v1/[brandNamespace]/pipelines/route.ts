import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  createPipeline,
  listPipelines,
  PipelineServiceError,
} from '@/lib/pipelines/pipeline-service';
import { PipelineParseError } from '@/lib/pipelines/pipeline-parser';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { readPipelineRequestText } from '@/lib/pipelines/pipeline-request';

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

function serializePipelineError(error: unknown): Response | null {
  if (error instanceof PipelineServiceError) {
    return Response.json(error.body ?? { error: error.message }, {
      status: error.status,
    });
  }

  if (error instanceof PipelineParseError) {
    return jsonError(400, error.message);
  }

  return null;
}

export const GET = v1Route(
  '[brandNamespace]/pipelines',
  async (
    request: Request,
    context: { params: Promise<{ brandNamespace: string }> },
  ): Promise<Response> => {
    const brand = await requireBrandForRoute(request, context.params);
    if (brand instanceof Response) return brand;

    const authResult = await getCurrentCanopyApiUser(request);

    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    try {
      const responseBody = await listPipelines(
        authResult.user,
        new URL(request.url).searchParams,
      );
      return Response.json(responseBody);
    } catch (error) {
      const response = serializePipelineError(error);
      if (response) {
        return response;
      }

      throw error;
    }
  },
);

export const POST = v1Route(
  '[brandNamespace]/pipelines',
  async (
    request: Request,
    context: { params: Promise<{ brandNamespace: string }> },
  ): Promise<Response> => {
    const brand = await requireBrandForRoute(request, context.params);
    if (brand instanceof Response) return brand;

    const authResult = await getCurrentCanopyApiUser(request);

    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const bodyText = await readPipelineRequestText(request);
    if (bodyText instanceof Response) return bodyText;

    try {
      const responseBody = await createPipeline(authResult.user, bodyText);
      return Response.json(responseBody, { status: 201 });
    } catch (error) {
      const response = serializePipelineError(error);
      if (response) {
        return response;
      }

      throw error;
    }
  },
);
