import { adminRoute } from '@/lib/observability/api-route';
import { parseAdminBody, requireAdminApi } from '@/lib/admin/route-support';
import {
  getCuratedPluginForAdmin,
  softDeleteCuratedPlugin,
  updateCuratedPlugin,
} from '@/lib/curated-plugins/admin/plugin-admin-service';
import { updateCuratedPluginBodySchema } from '@/lib/curated-plugins/admin/schemas';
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
  'plugin-catalog/plugins/[id]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await getCuratedPluginForAdmin(await readCatalogKey(params)),
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);

export const PATCH = adminRoute(
  'plugin-catalog/plugins/[id]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    const parsed = await parseAdminBody(request, updateCuratedPluginBodySchema);
    if (!parsed.ok) return parsed.response;
    try {
      return Response.json(
        await updateCuratedPlugin(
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
  'plugin-catalog/plugins/[id]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await softDeleteCuratedPlugin(
          await readCatalogKey(params),
          auth.principal.id,
        ),
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);
