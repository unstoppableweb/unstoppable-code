import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  deletePipeline,
  getPipelineDetail,
  PipelineServiceError,
  updatePipeline,
} from '@/lib/pipelines/pipeline-service';
import { PipelineParseError } from '@/lib/pipelines/pipeline-parser';
import {
  requirePipelinePackageVersion,
  requiredPipelinePackageClientVersion,
} from '@/lib/pipelines/pipeline-package-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { readPipelineRequestText } from '@/lib/pipelines/pipeline-request';

interface PipelineRouteContext {
  params: Promise<{ brandNamespace?: string; pipelineId: string }>;
}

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
  '[brandNamespace]/pipelines/[pipelineId]',
  async (
    request: Request,
    { params }: PipelineRouteContext,
  ): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;

    const authResult = await getCurrentCanopyApiUser(request);

    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const { pipelineId } = await params;

    try {
      const detail = await getPipelineDetail(authResult.user, pipelineId);
      if (detail.distributionMode === 'package') {
        const upgrade = requirePipelinePackageVersion(
          request,
          requiredPipelinePackageClientVersion(detail.package),
        );
        if (upgrade) return upgrade;
      }
      return Response.json(detail);
    } catch (error) {
      const response = serializePipelineError(error);
      if (response) {
        return response;
      }

      throw error;
    }
  },
);

async function updatePipelineRoute(
  request: Request,
  params: Promise<{ brandNamespace?: string; pipelineId: string }>,
): Promise<Response> {
  const brand = await requireBrandForRoute(request, params);
  if (brand instanceof Response) return brand;

  const authResult = await getCurrentCanopyApiUser(request);

  if (!authResult.ok) {
    return jsonError(authResult.status, authResult.error);
  }

  const { pipelineId } = await params;
  const bodyText = await readPipelineRequestText(request);
  if (bodyText instanceof Response) return bodyText;

  try {
    return Response.json(
      await updatePipeline(authResult.user, pipelineId, bodyText),
    );
  } catch (error) {
    const response = serializePipelineError(error);
    if (response) {
      return response;
    }

    throw error;
  }
}

export const PUT = v1Route(
  '[brandNamespace]/pipelines/[pipelineId]',
  async (
    request: Request,
    { params }: PipelineRouteContext,
  ): Promise<Response> => {
    return updatePipelineRoute(request, params);
  },
);

export const DELETE = v1Route(
  '[brandNamespace]/pipelines/[pipelineId]',
  async (
    request: Request,
    { params }: PipelineRouteContext,
  ): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;

    const authResult = await getCurrentCanopyApiUser(request);

    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const { pipelineId } = await params;

    try {
      await deletePipeline(authResult.user, pipelineId);
      return new Response(null, { status: 204 });
    } catch (error) {
      const response = serializePipelineError(error);
      if (response) {
        return response;
      }

      throw error;
    }
  },
);
