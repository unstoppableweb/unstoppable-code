import { v1Route } from '@/lib/observability/api-route';
import {
  bearerErrorResponse,
  jsonError,
  parseContextParam,
  parseDeviceIdParam,
  parseListQuery,
  requireOrgProjectsApiUser,
} from '@/lib/tracked-workspaces/bearer-support';
import {
  listCatalog,
  type CatalogListOptions,
} from '@/lib/tracked-workspaces/tracked-workspace-service';

export const dynamic = 'force-dynamic';

/**
 * The desktop's catalog read. The page `revision` doubles as the ETag so a
 * refresh with `If-None-Match` costs one query and no payload when nothing
 * changed. Never cached by intermediaries: the body is per user.
 */
export const GET = v1Route(
  'projects/catalog',
  async (request: Request): Promise<Response> => {
    const auth = await requireOrgProjectsApiUser(request, { growth: false });
    if (!auth.ok) return auth.response;

    const searchParams = new URL(request.url).searchParams;
    const contextParam = parseContextParam(searchParams.get('context'));
    if (!contextParam.ok) return jsonError(400, contextParam.error);
    const query = parseListQuery(searchParams);
    if (!query.ok) return jsonError(400, query.error);
    const deviceId = parseDeviceIdParam(searchParams.get('deviceId'));
    if (!deviceId.ok) return jsonError(400, deviceId.error);

    const options: CatalogListOptions = {
      ...query.value,
      ...(deviceId.value ? { deviceId: deviceId.value } : {}),
    };
    try {
      const page = await listCatalog(auth.user, contextParam.value, options);
      const etag = `"${page.revision}"`;
      const headers = { ETag: etag, 'Cache-Control': 'private, no-cache' };
      if (request.headers.get('if-none-match') === etag) {
        return new Response(null, { status: 304, headers });
      }
      return Response.json(page, { headers });
    } catch (error) {
      return bearerErrorResponse(error);
    }
  },
);
