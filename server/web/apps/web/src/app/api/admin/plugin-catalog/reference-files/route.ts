import { adminRoute } from '@/lib/observability/api-route';
import { parseAdminBody, requireAdminApi } from '@/lib/admin/route-support';
import {
  createCuratedReferenceFile,
  listCuratedReferenceFilesForAdmin,
} from '@/lib/curated-plugins/admin/reference-file-admin-service';
import { createCuratedReferenceFileBodySchema } from '@/lib/curated-plugins/admin/schemas';
import { serializePluginCatalogAdminError } from '@/lib/curated-plugins/admin/errors';

export const dynamic = 'force-dynamic';

function errorResponse(error: unknown): Response {
  const serialized = serializePluginCatalogAdminError(error);
  return Response.json(
    { error: serialized.error },
    { status: serialized.status },
  );
}

export const GET = adminRoute(
  'plugin-catalog/reference-files',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(await listCuratedReferenceFilesForAdmin());
    } catch (error) {
      return errorResponse(error);
    }
  },
);

export const POST = adminRoute(
  'plugin-catalog/reference-files',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    const parsed = await parseAdminBody(
      request,
      createCuratedReferenceFileBodySchema,
    );
    if (!parsed.ok) return parsed.response;
    try {
      return Response.json(
        await createCuratedReferenceFile(parsed.data, auth.principal.id),
        { status: 201 },
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);
