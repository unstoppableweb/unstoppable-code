import { v1Route } from '@/lib/observability/api-route';
import { handleMcpEndpointRequest } from '@/lib/mcp-server/endpoint';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'mcp/account',
  (request: Request): Promise<Response> =>
    handleMcpEndpointRequest(request, 'account'),
);
