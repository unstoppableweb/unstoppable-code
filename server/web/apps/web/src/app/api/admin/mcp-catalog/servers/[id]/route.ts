import { adminRoute } from '@/lib/observability/api-route';
import {
  getCuratedMcpServerForAdmin,
  softDeleteCuratedMcpServer,
  updateCuratedMcpServer,
} from '@/lib/curated-mcp/admin/catalog-admin-service';
import { updateCuratedMcpServerBodySchema } from '@/lib/curated-mcp/admin/schemas';
import { requireAdminApi } from '@/lib/admin/route-support';
import {
  catalogAdminErrorResponse,
  parseCatalogAdminBody,
} from '@/lib/curated-mcp/admin/route-support';
import { CatalogAdminServiceError } from '@/lib/curated-mcp/admin/errors';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ id: string }>;
}

async function readIdentifier(
  params: RouteContext['params'],
): Promise<{ key: string }> {
  const key = (await params).id.trim();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) || key.length > 64) {
    throw new CatalogAdminServiceError(400, 'Invalid curated MCP server key');
  }
  return { key };
}

export const GET = adminRoute(
  'mcp-catalog/servers/[id]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await getCuratedMcpServerForAdmin(await readIdentifier(params)),
      );
    } catch (error) {
      return catalogAdminErrorResponse(error);
    }
  },
);

export const PATCH = adminRoute(
  'mcp-catalog/servers/[id]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    const parsed = await parseCatalogAdminBody(
      request,
      updateCuratedMcpServerBodySchema,
    );
    if (!parsed.ok) return parsed.response;
    try {
      return Response.json(
        await updateCuratedMcpServer(
          await readIdentifier(params),
          parsed.data,
          auth.principal.id,
        ),
      );
    } catch (error) {
      return catalogAdminErrorResponse(error);
    }
  },
);

export const DELETE = adminRoute(
  'mcp-catalog/servers/[id]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await softDeleteCuratedMcpServer(
          await readIdentifier(params),
          auth.principal.id,
        ),
      );
    } catch (error) {
      return catalogAdminErrorResponse(error);
    }
  },
);
