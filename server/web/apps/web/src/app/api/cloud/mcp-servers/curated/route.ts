import { cloudRoute } from '@/lib/observability/api-route';
import { respondCloudCuratedMcpServers } from '@/lib/cloud/read-responses/curated-mcp-servers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Browser-session twin of `GET /api/v1/[brandNamespace]/mcp-servers/curated`,
 * which is Bearer-API-key authenticated for desktop/API clients. The hosted
 * cloud UI authenticates with the session cookie like every other
 * `/api/cloud/*` route, with the brand resolved from the request host.
 */
export const GET = cloudRoute(
  'mcp-servers/curated',
  respondCloudCuratedMcpServers,
);
