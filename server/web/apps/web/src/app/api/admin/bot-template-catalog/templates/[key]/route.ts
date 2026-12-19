import { adminRoute } from '@/lib/observability/api-route';
import { requireAdminApi } from '@/lib/admin/route-support';
import { pipelineCatalogErrorResponse } from '@/lib/curated-pipelines/admin/errors';
import { readExpectedRevision } from '@/lib/curated-pipelines/admin/schemas';
import {
  parseBotTemplateAdminBody,
  updateBotTemplateSchema,
} from '@/lib/curated-bot-templates/admin-schemas';
import {
  getAdminCuratedBotTemplate,
  updateCuratedBotTemplate,
} from '@/lib/curated-bot-templates/admin-service';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ key: string }>;
}

const etag = (revision: number) => ({ ETag: `"${String(revision)}"` });

export const GET = adminRoute(
  'bot-template-catalog/templates/[key]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      const row = await getAdminCuratedBotTemplate((await params).key);
      return Response.json(row, { headers: etag(row.revision) });
    } catch (error) {
      return pipelineCatalogErrorResponse(error);
    }
  },
);

export const PATCH = adminRoute(
  'bot-template-catalog/templates/[key]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      const expectedRevision = readExpectedRevision(request);
      const row = await updateCuratedBotTemplate(
        (await params).key,
        await parseBotTemplateAdminBody(request, updateBotTemplateSchema),
        expectedRevision,
        auth.principal.id,
      );
      return Response.json(row, { headers: etag(row.revision) });
    } catch (error) {
      return pipelineCatalogErrorResponse(error);
    }
  },
);

/** Deactivates the entry and every brand link; the row is kept. */
export const DELETE = adminRoute(
  'bot-template-catalog/templates/[key]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      const row = await updateCuratedBotTemplate(
        (await params).key,
        {},
        readExpectedRevision(request),
        auth.principal.id,
        true,
      );
      return Response.json(row, { headers: etag(row.revision) });
    } catch (error) {
      return pipelineCatalogErrorResponse(error);
    }
  },
);
