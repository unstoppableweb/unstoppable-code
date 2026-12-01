import { adminRoute } from '@/lib/observability/api-route';
import { requireAdminApi } from '@/lib/admin/route-support';
import { getAdminCuratedAutomation } from '@/lib/curated-automations/catalog-service';
import { updateCuratedAutomation } from '@/lib/curated-automations/admin/automation-admin-service';
import {
  parseAutomationAdminBody,
  readAutomationKey,
  readExpectedRevision,
  updateAutomationSchema,
} from '@/lib/curated-automations/admin/schemas';
import { automationCatalogErrorResponse } from '@/lib/curated-automations/admin/errors';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ key: string }>;
}

export const GET = adminRoute(
  'automation-catalog/automations/[key]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      const row = await getAdminCuratedAutomation(
        readAutomationKey((await params).key),
      );
      return Response.json(row, {
        headers: { ETag: `"${String(row.revision)}"` },
      });
    } catch (error) {
      return automationCatalogErrorResponse(error);
    }
  },
);

export const PATCH = adminRoute(
  'automation-catalog/automations/[key]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      const row = await updateCuratedAutomation(
        readAutomationKey((await params).key),
        await parseAutomationAdminBody(request, updateAutomationSchema),
        readExpectedRevision(request),
        auth.principal.id,
      );
      return Response.json(row, {
        headers: { ETag: `"${String(row.revision)}"` },
      });
    } catch (error) {
      return automationCatalogErrorResponse(error);
    }
  },
);

export const DELETE = adminRoute(
  'automation-catalog/automations/[key]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      const row = await updateCuratedAutomation(
        readAutomationKey((await params).key),
        {},
        readExpectedRevision(request),
        auth.principal.id,
        true,
      );
      return Response.json(row, {
        headers: { ETag: `"${String(row.revision)}"` },
      });
    } catch (error) {
      return automationCatalogErrorResponse(error);
    }
  },
);
