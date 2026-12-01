import { adminRoute } from '@/lib/observability/api-route';
import { requireAdminApi } from '@/lib/admin/route-support';
import { listAdminCuratedAutomations } from '@/lib/curated-automations/catalog-service';
import { createCuratedAutomation } from '@/lib/curated-automations/admin/automation-admin-service';
import {
  createAutomationSchema,
  parseAutomationAdminBody,
} from '@/lib/curated-automations/admin/schemas';
import { automationCatalogErrorResponse } from '@/lib/curated-automations/admin/errors';

export const dynamic = 'force-dynamic';

export const GET = adminRoute(
  'automation-catalog/automations',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await listAdminCuratedAutomations(new URL(request.url).searchParams),
      );
    } catch (error) {
      return automationCatalogErrorResponse(error);
    }
  },
);

export const POST = adminRoute(
  'automation-catalog/automations',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      const row = await createCuratedAutomation(
        await parseAutomationAdminBody(request, createAutomationSchema),
        auth.principal.id,
      );
      return Response.json(row, {
        status: 201,
        headers: { ETag: `"${String(row.revision)}"` },
      });
    } catch (error) {
      return automationCatalogErrorResponse(error);
    }
  },
);
