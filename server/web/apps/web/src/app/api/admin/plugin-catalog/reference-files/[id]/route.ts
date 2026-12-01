import { adminRoute } from '@/lib/observability/api-route';
import { parseAdminBody, requireAdminApi } from '@/lib/admin/route-support';
import {
  deleteCuratedReferenceFile,
  getCuratedReferenceFileForAdmin,
  updateCuratedReferenceFile,
} from '@/lib/curated-plugins/admin/reference-file-admin-service';
import { updateCuratedReferenceFileBodySchema } from '@/lib/curated-plugins/admin/schemas';
import { serializePluginCatalogAdminError } from '@/lib/curated-plugins/admin/errors';
import { readCatalogKey } from '../../_lib';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ id: string }>;
}

function errorResponse(error: unknown): Response {
  const serialized = serializePluginCatalogAdminError(error);
  return Response.json(
    { error: serialized.error },
    { status: serialized.status },
  );
}

export const GET = adminRoute(
  'plugin-catalog/reference-files/[id]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await getCuratedReferenceFileForAdmin(await readCatalogKey(params)),
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);

export const PATCH = adminRoute(
  'plugin-catalog/reference-files/[id]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    const parsed = await parseAdminBody(
      request,
      updateCuratedReferenceFileBodySchema,
    );
    if (!parsed.ok) return parsed.response;
    try {
      return Response.json(
        await updateCuratedReferenceFile(
          await readCatalogKey(params),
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
  'plugin-catalog/reference-files/[id]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await deleteCuratedReferenceFile(
          await readCatalogKey(params),
          auth.principal.id,
        ),
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);
