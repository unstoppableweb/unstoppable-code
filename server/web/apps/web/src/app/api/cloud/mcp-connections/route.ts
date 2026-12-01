import { cloudRoute } from '@/lib/observability/api-route';
import { respondCloudMcpConnections } from '@/lib/cloud/read-responses/mcp-connections';
import { connectionRoute } from '@/lib/mcp-connections/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = cloudRoute('mcp-connections', respondCloudMcpConnections);
export const POST = cloudRoute(
  'mcp-connections',
  connectionRoute('start', false),
);
