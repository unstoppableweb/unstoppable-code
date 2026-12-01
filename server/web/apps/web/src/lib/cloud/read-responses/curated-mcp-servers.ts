import {
  MCP_CATALOG_API_VERSION,
  type CuratedMcpServerListResponse,
} from '@canopy/protocol/mcp-catalog';
import { requireBrandForRequest } from '@/lib/brand';
import { listActiveCuratedServers } from '@/lib/curated-mcp/catalog-service';
import { getCurrentSessionUser } from '@/lib/session-user';

/**
 * `GET /api/cloud/mcp-servers/curated[?popular=true]`; shared with the first
 * screen (see `workspaces.ts`).
 */
export async function respondCloudCuratedMcpServers(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request, {
    allowAnonymous: true,
  });
  if (!auth.ok) return auth.response;
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;

  const response: CuratedMcpServerListResponse = {
    version: MCP_CATALOG_API_VERSION,
    servers: await listActiveCuratedServers(brand.id, {
      popularOnly: new URL(request.url).searchParams.get('popular') === 'true',
    }),
  };
  return Response.json(response);
}
