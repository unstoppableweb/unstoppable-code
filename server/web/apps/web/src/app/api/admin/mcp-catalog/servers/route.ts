import { adminRoute } from '@/lib/observability/api-route';
import {
  createCuratedMcpServer,
  listCuratedMcpServersForAdmin,
} from '@/lib/curated-mcp/admin/catalog-admin-service';
import { createCuratedMcpServerBodySchema } from '@/lib/curated-mcp/admin/schemas';
import { requireAdminApi } from '@/lib/admin/route-support';
import {
  catalogAdminErrorResponse,
  parseCatalogAdminBody,
} from '@/lib/curated-mcp/admin/route-support';

export const dynamic = 'force-dynamic';

export const GET = adminRoute(
  'mcp-catalog/servers',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    const search = new URL(request.url).searchParams;
    try {
      return Response.json(
        await listCuratedMcpServersForAdmin({
          brand: search.get('brand')?.trim() || undefined,
          includeInactive: search.get('includeInactive') === 'true',
        }),
      );
    } catch (error) {
      return catalogAdminErrorResponse(error);
    }
  },
);

export const POST = adminRoute(
  'mcp-catalog/servers',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    const parsed = await parseCatalogAdminBody(
      request,
      createCuratedMcpServerBodySchema,
    );
    if (!parsed.ok) return parsed.response;
    try {
      return Response.json(
        await createCuratedMcpServer(parsed.data, auth.principal.id),
        { status: 201 },
      );
    } catch (error) {
      return catalogAdminErrorResponse(error);
    }
  },
);
