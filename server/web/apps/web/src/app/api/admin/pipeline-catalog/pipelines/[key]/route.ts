import { adminRoute } from '@/lib/observability/api-route';
import { requireAdminApi } from '@/lib/admin/route-support';
import { getAdminCuratedPipeline } from '@/lib/curated-pipelines/catalog-service';
import { updateCuratedPipeline } from '@/lib/curated-pipelines/admin/pipeline-admin-service';
import {
  updatePipelineSchema,
  parsePipelineAdminBody,
  readPipelineKey,
  readExpectedRevision,
} from '@/lib/curated-pipelines/admin/schemas';
import { pipelineCatalogErrorResponse } from '@/lib/curated-pipelines/admin/errors';
export const dynamic = 'force-dynamic';
interface Context {
  params: Promise<{ key: string }>;
}
export const GET = adminRoute(
  'pipeline-catalog/pipelines/[key]',
  async (request: Request, { params }: Context) => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      const row = await getAdminCuratedPipeline(
        readPipelineKey((await params).key),
      );
      return Response.json(row, { headers: { ETag: `"${row.revision}"` } });
    } catch (error) {
      return pipelineCatalogErrorResponse(error);
    }
  },
);
export const PATCH = adminRoute(
  'pipeline-catalog/pipelines/[key]',
  async (request: Request, { params }: Context) => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      const revision = readExpectedRevision(request);
      const row = await updateCuratedPipeline(
        readPipelineKey((await params).key),
        await parsePipelineAdminBody(request, updatePipelineSchema),
        revision,
        auth.principal.id,
      );
      return Response.json(row, { headers: { ETag: `"${row.revision}"` } });
    } catch (error) {
      return pipelineCatalogErrorResponse(error);
    }
  },
);
export const DELETE = adminRoute(
  'pipeline-catalog/pipelines/[key]',
  async (request: Request, { params }: Context) => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      const row = await updateCuratedPipeline(
        readPipelineKey((await params).key),
        {},
        readExpectedRevision(request),
        auth.principal.id,
        true,
      );
      return Response.json(row, { headers: { ETag: `"${row.revision}"` } });
    } catch (error) {
      return pipelineCatalogErrorResponse(error);
    }
  },
);
