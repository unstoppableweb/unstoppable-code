import { adminRoute } from '@/lib/observability/api-route';
import { requireAdminApi } from '@/lib/admin/route-support';
import { pipelineCatalogErrorResponse } from '@/lib/curated-pipelines/admin/errors';
import {
  createBotTemplateSchema,
  parseBotTemplateAdminBody,
} from '@/lib/curated-bot-templates/admin-schemas';
import {
  createCuratedBotTemplate,
  listAdminCuratedBotTemplates,
} from '@/lib/curated-bot-templates/admin-service';

export const dynamic = 'force-dynamic';

export const GET = adminRoute(
  'bot-template-catalog/templates',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await listAdminCuratedBotTemplates(new URL(request.url).searchParams),
      );
    } catch (error) {
      return pipelineCatalogErrorResponse(error);
    }
  },
);

export const POST = adminRoute(
  'bot-template-catalog/templates',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      const row = await createCuratedBotTemplate(
        await parseBotTemplateAdminBody(request, createBotTemplateSchema),
        auth.principal.id,
      );
      return Response.json(row, {
        status: 201,
        headers: { ETag: `"${String(row.revision)}"` },
      });
    } catch (error) {
      return pipelineCatalogErrorResponse(error);
    }
  },
);
