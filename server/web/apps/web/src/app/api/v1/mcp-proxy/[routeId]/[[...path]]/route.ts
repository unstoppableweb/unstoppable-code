import { v1Route } from '@/lib/observability/api-route';
import { proxyMcpRequest } from '@/lib/mcp-connections/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handle = v1Route(
  'mcp-proxy/[routeId]/[[...path]]',
  async (
    request: Request,
    context: { params: Promise<{ routeId: string; path?: string[] }> },
  ): Promise<Response> => {
    const { routeId, path } = await context.params;
    return proxyMcpRequest(request, routeId, path);
  },
);

export const POST = handle;
export const GET = handle;
export const DELETE = handle;
export const OPTIONS = v1Route(
  'mcp-proxy/[routeId]/[[...path]]',
  async (): Promise<Response> => new Response(null, { status: 204 }),
);
