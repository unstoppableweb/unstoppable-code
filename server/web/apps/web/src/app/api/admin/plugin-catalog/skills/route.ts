import { adminRoute } from '@/lib/observability/api-route';
import { parseAdminBody, requireAdminApi } from '@/lib/admin/route-support';
import {
  createCuratedSkill,
  listCuratedSkillsForAdmin,
} from '@/lib/curated-plugins/admin/skill-admin-service';
import { createCuratedSkillBodySchema } from '@/lib/curated-plugins/admin/schemas';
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
  'plugin-catalog/skills',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    const search = new URL(request.url).searchParams;
    try {
      return Response.json(
        await listCuratedSkillsForAdmin({
          includeInactive: search.get('includeInactive') === 'true',
        }),
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);

export const POST = adminRoute(
  'plugin-catalog/skills',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    const parsed = await parseAdminBody(request, createCuratedSkillBodySchema);
    if (!parsed.ok) return parsed.response;
    try {
      return Response.json(
        await createCuratedSkill(parsed.data, auth.principal.id),
        { status: 201 },
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);
