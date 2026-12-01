import { adminRoute } from '@/lib/observability/api-route';
import {
  BrandAdminServiceError,
  deleteBrand,
  getBrandForAdmin,
  serializeBrandAdminError,
  updateBrand,
} from '@/lib/admin/brands-service';
import { updateBrandBodySchema } from '@/lib/admin/brands-schemas';
import { parseAdminBody, requireAdminApi } from '@/lib/admin/route-support';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ externalId: string }>;
}

async function readExternalId(params: RouteContext['params']): Promise<string> {
  const externalId = (await params).externalId.trim();
  if (
    externalId.length > 64 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(externalId)
  ) {
    throw new BrandAdminServiceError(400, 'Invalid brand external ID');
  }
  return externalId;
}

function errorResponse(error: unknown): Response {
  const serialized = serializeBrandAdminError(error);
  return Response.json(
    { error: serialized.error },
    { status: serialized.status },
  );
}

export const GET = adminRoute(
  'brands/[externalId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await getBrandForAdmin(await readExternalId(params)),
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);

export const PATCH = adminRoute(
  'brands/[externalId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    const parsed = await parseAdminBody(request, updateBrandBodySchema);
    if (!parsed.ok) return parsed.response;
    try {
      return Response.json(
        await updateBrand(
          await readExternalId(params),
          parsed.data,
          auth.principal.id,
        ),
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);

export const DELETE = adminRoute(
  'brands/[externalId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await deleteBrand(await readExternalId(params), auth.principal.id),
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);
