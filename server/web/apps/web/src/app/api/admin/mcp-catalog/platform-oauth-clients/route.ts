import { adminRoute } from '@/lib/observability/api-route';
import {
  createPlatformOAuthClient,
  listPlatformOAuthClients,
} from '@/lib/curated-mcp/admin/platform-oauth-client-admin-service';
import { createPlatformOAuthClientBodySchema } from '@/lib/curated-mcp/admin/schemas';
import { requireAdminApi } from '@/lib/admin/route-support';
import {
  catalogAdminErrorResponse,
  parseCatalogAdminBody,
} from '@/lib/curated-mcp/admin/route-support';

export const dynamic = 'force-dynamic';

export const GET = adminRoute(
  'mcp-catalog/platform-oauth-clients',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(await listPlatformOAuthClients());
    } catch (error) {
      return catalogAdminErrorResponse(error);
    }
  },
);

export const POST = adminRoute(
  'mcp-catalog/platform-oauth-clients',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    const parsed = await parseCatalogAdminBody(
      request,
      createPlatformOAuthClientBodySchema,
    );
    if (!parsed.ok) return parsed.response;
    try {
      return Response.json(
        await createPlatformOAuthClient(parsed.data, auth.principal.id),
        { status: 201 },
      );
    } catch (error) {
      return catalogAdminErrorResponse(error);
    }
  },
);
