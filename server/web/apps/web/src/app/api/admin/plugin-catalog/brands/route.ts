import { adminRoute } from '@/lib/observability/api-route';
import { requireAdminApi } from '@/lib/admin/route-support';
import { listBrandsForAdmin } from '@/lib/admin/brands-service';

export const dynamic = 'force-dynamic';

/**
 * The brands a curated plugin can be published to, served so admin clients can
 * offer them without hardcoding brand keys.
 *
 * `/api/admin/brands` already exposes brands for general admin use. This
 * catalog-scoped view exists because a plugin with no brand rows is invisible
 * in every catalog, so an authoring UI has to know the full brand list to
 * default new plugins sensibly — and hardcoding `canopy`/`unstoppable-code` in
 * hub-web would be the same cross-repo copy the roles endpoint exists to
 * avoid.
 */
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
