import { cloudRoute } from '@/lib/observability/api-route';
import { respondCloudCuratedMcpServers } from '@/lib/cloud/read-responses/curated-mcp-servers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const GET = cloudRoute(
  'mcp-servers/curated',
  respondCloudCuratedMcpServers,
);
