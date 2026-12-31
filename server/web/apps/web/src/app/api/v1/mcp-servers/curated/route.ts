import {
  MCP_CATALOG_API_VERSION,
  type CuratedMcpServerListResponse,
} from '@canopy/protocol/mcp-catalog';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { listActiveCuratedServers } from '@/lib/curated-mcp/catalog-service';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

export const GET = v1Route(
  'mcp-servers/curated',
  async (request: Request): Promise<Response> => {
    const brand = await getBrandForCurrentRequest();
    const response: CuratedMcpServerListResponse = {
      version: MCP_CATALOG_API_VERSION,
      servers: await listActiveCuratedServers(brand.id, {
        popularOnly:
          new URL(request.url).searchParams.get('popular') === 'true',
      }),
    };
    return Response.json(response, {
      headers: {
        'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=3600',
        Vary: 'Host',
      },
    });
  },
);
