import { adminRoute } from '@/lib/observability/api-route';
import { requireAdminApi } from '@/lib/admin/route-support';
import { listAdminCuratedPipelines } from '@/lib/curated-pipelines/catalog-service';
import { createCuratedPipeline } from '@/lib/curated-pipelines/admin/pipeline-admin-service';
import {
  createPipelineSchema,
  parsePipelineAdminBody,
} from '@/lib/curated-pipelines/admin/schemas';
import { pipelineCatalogErrorResponse } from '@/lib/curated-pipelines/admin/errors';
export const dynamic = 'force-dynamic';
export const GET = adminRoute(
  'pipeline-catalog/pipelines',
  async (request: Request) => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await listAdminCuratedPipelines(new URL(request.url).searchParams),
      );
    } catch (error) {
      return pipelineCatalogErrorResponse(error);
    }
  },
);
export const POST = adminRoute(
  'pipeline-catalog/pipelines',
  async (request: Request) => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      const row = await createCuratedPipeline(
        await parsePipelineAdminBody(request, createPipelineSchema),
        auth.principal.id,
      );
      return Response.json(row, {
        status: 201,
        headers: { ETag: `"${row.revision}"` },
      });
    } catch (error) {
      return pipelineCatalogErrorResponse(error);
    }
  },
);
