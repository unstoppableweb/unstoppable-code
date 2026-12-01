import {
  MCP_CATALOG_API_VERSION,
  type CuratedMcpServerListResponse,
} from '@canopy/protocol/mcp-catalog';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { listActiveCuratedServers } from '@/lib/curated-mcp/catalog-service';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ brandNamespace: string }>;
}

export const GET = v1Route(
  '[brandNamespace]/mcp-servers/curated',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;

    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) {
      return Response.json({ error: auth.error }, { status: auth.status });
    }

    const response: CuratedMcpServerListResponse = {
      version: MCP_CATALOG_API_VERSION,
      servers: await listActiveCuratedServers(brand.id, {
        popularOnly:
          new URL(request.url).searchParams.get('popular') === 'true',
      }),
    };
    return Response.json(response);
  },
);
