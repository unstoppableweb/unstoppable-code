import { adminRoute } from '@/lib/observability/api-route';
import {
  deletePlatformOAuthClient,
  getPlatformOAuthClient,
  updatePlatformOAuthClient,
} from '@/lib/curated-mcp/admin/platform-oauth-client-admin-service';
import { updatePlatformOAuthClientBodySchema } from '@/lib/curated-mcp/admin/schemas';
import { requireAdminApi } from '@/lib/admin/route-support';
import {
  catalogAdminErrorResponse,
  parseCatalogAdminBody,
} from '@/lib/curated-mcp/admin/route-support';
import { CatalogAdminServiceError } from '@/lib/curated-mcp/admin/errors';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ externalId: string }>;
}

const EXTERNAL_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function readExternalId(params: RouteContext['params']): Promise<string> {
  const externalId = (await params).externalId.trim().toLowerCase();
  if (!EXTERNAL_ID.test(externalId)) {
    throw new CatalogAdminServiceError(
      400,
      'Invalid platform OAuth client external ID',
    );
  }
  return externalId;
}

export const GET = adminRoute(
  'mcp-catalog/platform-oauth-clients/[externalId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await getPlatformOAuthClient(await readExternalId(params)),
      );
    } catch (error) {
      return catalogAdminErrorResponse(error);
    }
  },
);

export const PATCH = adminRoute(
  'mcp-catalog/platform-oauth-clients/[externalId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    const parsed = await parseCatalogAdminBody(
      request,
      updatePlatformOAuthClientBodySchema,
    );
    if (!parsed.ok) return parsed.response;
    try {
      return Response.json(
        await updatePlatformOAuthClient(
          await readExternalId(params),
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
  'mcp-catalog/platform-oauth-clients/[externalId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await deletePlatformOAuthClient(
          await readExternalId(params),
          auth.principal.id,
        ),
      );
    } catch (error) {
      return catalogAdminErrorResponse(error);
    }
  },
);
