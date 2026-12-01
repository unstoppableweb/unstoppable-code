import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { getCuratedPipelineContent } from '@/lib/curated-pipelines/catalog-service';
import { pipelineCatalogErrorResponse } from '@/lib/curated-pipelines/admin/errors';
export const dynamic = 'force-dynamic';
export const GET = v1Route(
  'v1/[brandNamespace]/pipelines/curated/[key]/content',
  async (
    request: Request,
    { params }: { params: Promise<{ brandNamespace: string; key: string }> },
  ) => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok)
      return Response.json({ error: auth.error }, { status: auth.status });
    try {
      const result = await getCuratedPipelineContent(
        brand.id,
        (await params).key,
      );
      return Response.json(result, {
        headers: { 'Cache-Control': 'private, no-store' },
      });
    } catch (error) {
      return pipelineCatalogErrorResponse(error);
    }
  },
);
