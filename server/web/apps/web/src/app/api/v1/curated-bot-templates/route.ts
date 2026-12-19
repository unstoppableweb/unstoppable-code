import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRequest } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { pipelineCatalogErrorResponse } from '@/lib/curated-pipelines/admin/errors';
import { listCuratedBotTemplates } from '@/lib/curated-bot-templates/catalog-service';

export const dynamic = 'force-dynamic';

/** The desktop's read: the templates the key's brand sees. */
export const GET = v1Route(
  'curated-bot-templates',
  async (request: Request): Promise<Response> => {
    const brand = await requireBrandForRequest(request);
    if (brand instanceof Response) return brand;
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) {
      return Response.json({ error: auth.error }, { status: auth.status });
    }
    try {
      return Response.json(
        await listCuratedBotTemplates(
          brand.id,
          new URL(request.url).searchParams,
        ),
        { headers: { 'Cache-Control': 'private, no-store' } },
      );
    } catch (error) {
      return pipelineCatalogErrorResponse(error);
    }
  },
);
