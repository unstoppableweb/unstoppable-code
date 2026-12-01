import { adminRoute } from '@/lib/observability/api-route';
import {
  createBrand,
  listBrandsForAdmin,
  serializeBrandAdminError,
} from '@/lib/admin/brands-service';
import { createBrandBodySchema } from '@/lib/admin/brands-schemas';
import { parseAdminBody, requireAdminApi } from '@/lib/admin/route-support';

export const dynamic = 'force-dynamic';

function errorResponse(error: unknown): Response {
  const serialized = serializeBrandAdminError(error);
  return Response.json(
    { error: serialized.error },
    { status: serialized.status },
  );
}

export const GET = adminRoute(
  'brands',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(await listBrandsForAdmin());
    } catch (error) {
      return errorResponse(error);
    }
  },
);

export const POST = adminRoute(
  'brands',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    const parsed = await parseAdminBody(request, createBrandBodySchema);
    if (!parsed.ok) return parsed.response;
    try {
      return Response.json(await createBrand(parsed.data, auth.principal.id), {
        status: 201,
      });
    } catch (error) {
      return errorResponse(error);
    }
  },
);
