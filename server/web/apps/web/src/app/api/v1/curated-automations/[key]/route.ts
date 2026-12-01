import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRequest } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { getCuratedAutomation } from '@/lib/curated-automations/catalog-service';
import { automationCatalogErrorResponse } from '@/lib/curated-automations/admin/errors';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ key: string }>;
}

export const GET = v1Route(
  'curated-automations/[key]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const brand = await requireBrandForRequest(request);
    if (brand instanceof Response) return brand;
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) {
      return Response.json({ error: auth.error }, { status: auth.status });
    }
    try {
      const result = await getCuratedAutomation(brand.id, (await params).key);
      return Response.json(result, {
        headers: { 'Cache-Control': 'private, no-store' },
      });
    } catch (error) {
      return automationCatalogErrorResponse(error);
    }
  },
);
