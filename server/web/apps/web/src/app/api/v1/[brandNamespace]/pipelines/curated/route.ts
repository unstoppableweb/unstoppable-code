import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { listCuratedPipelines } from '@/lib/curated-pipelines/catalog-service';
import { pipelineCatalogErrorResponse } from '@/lib/curated-pipelines/admin/errors';
export const dynamic = 'force-dynamic';
export const GET = v1Route(
  'v1/[brandNamespace]/pipelines/curated',
  async (
    request: Request,
    { params }: { params: Promise<{ brandNamespace: string }> },
  ) => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok)
      return Response.json({ error: auth.error }, { status: auth.status });
    try {
      const result = await listCuratedPipelines(
        brand.id,
        new URL(request.url).searchParams,
      );
      return Response.json(result, {
        headers: { 'Cache-Control': 'private, no-store' },
      });
    } catch (error) {
      return pipelineCatalogErrorResponse(error);
    }
  },
);
