import { adminRoute } from '@/lib/observability/api-route';
import { parseAdminBody, requireAdminApi } from '@/lib/admin/route-support';
import {
  getCuratedSkillForAdmin,
  softDeleteCuratedSkill,
  updateCuratedSkill,
} from '@/lib/curated-plugins/admin/skill-admin-service';
import { updateCuratedSkillBodySchema } from '@/lib/curated-plugins/admin/schemas';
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
  'plugin-catalog/skills/[id]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await getCuratedSkillForAdmin(await readCatalogKey(params)),
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);

export const PATCH = adminRoute(
  'plugin-catalog/skills/[id]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    const parsed = await parseAdminBody(request, updateCuratedSkillBodySchema);
    if (!parsed.ok) return parsed.response;
    try {
      return Response.json(
        await updateCuratedSkill(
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
  'plugin-catalog/skills/[id]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await softDeleteCuratedSkill(
          await readCatalogKey(params),
          auth.principal.id,
        ),
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);
