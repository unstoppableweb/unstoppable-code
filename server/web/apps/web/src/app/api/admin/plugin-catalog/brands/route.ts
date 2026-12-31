import { adminRoute } from '@/lib/observability/api-route';
import { requireAdminApi } from '@/lib/admin/route-support';
import { listBrandsForAdmin } from '@/lib/admin/brands-service';

export const dynamic = 'force-dynamic';

export const GET = adminRoute(
  'plugin-catalog/brands',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;

    const brands = await listBrandsForAdmin();

    return Response.json({
      brands: brands.map((brand) => ({
        externalId: brand.externalId,
        name: brand.name,
      })),
    });
  },
);
