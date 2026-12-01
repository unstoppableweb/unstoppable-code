import { internalRoute } from '@/lib/observability/api-route';
import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { runMcpConnectionsRefresh } from '@/lib/mcp-connections/refresh-run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

export const POST = internalRoute(
  'mcp-connections/refresh',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok)
      return Response.json({ error: auth.error }, { status: auth.status });
    return Response.json(await runMcpConnectionsRefresh(), {
      headers: { 'Cache-Control': 'no-store' },
    });
  },
);
