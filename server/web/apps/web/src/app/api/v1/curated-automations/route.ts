import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRequest } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { listCuratedAutomations } from '@/lib/curated-automations/catalog-service';
import { automationCatalogErrorResponse } from '@/lib/curated-automations/admin/errors';

export const dynamic = 'force-dynamic';

export const GET = v1Route(
  'curated-automations',
  async (request: Request): Promise<Response> => {
    const brand = await requireBrandForRequest(request);
    if (brand instanceof Response) return brand;
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) {
      return Response.json({ error: auth.error }, { status: auth.status });
    }
    try {
      const result = await listCuratedAutomations(
        brand.id,
        new URL(request.url).searchParams,
      );
      return Response.json(result, {
        headers: { 'Cache-Control': 'private, no-store' },
      });
    } catch (error) {
      return automationCatalogErrorResponse(error);
    }
  },
);
