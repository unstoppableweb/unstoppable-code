import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { runExternalAgentRetention } from '@/lib/external-agents/retention';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const log = loggerFor('external-agents/retention-route');
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const;

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE_HEADERS });
}

/**
 * Enforces MCP and OAuth retention through `runExternalAgentRetention`, which
 * the scheduler also calls. It runs whether or not the MCP flag is on, because
 * removing expired data is always safe.
 */
export const POST = internalRoute(
  'external-agents/retention',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) return jsonResponse({ error: auth.error }, auth.status);

    try {
      const result = await runExternalAgentRetention(new Date());
      log.info('external agent retention sweep completed', result);
      return jsonResponse(result);
    } catch {
      log.error('external agent retention sweep failed');
      return jsonResponse({ error: 'retention sweep failed' }, 500);
    }
  },
);
