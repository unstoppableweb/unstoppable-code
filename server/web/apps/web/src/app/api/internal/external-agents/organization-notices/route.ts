import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { runOrganizationAgentNotices } from '@/lib/external-agents/organization-notices';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const log = loggerFor('external-agents/organization-notices-route');
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const;

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE_HEADERS });
}

export const POST = internalRoute(
  'external-agents/organization-notices',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) return jsonResponse({ error: auth.error }, auth.status);

    try {
      // Queued notices wait, unconsumed, while the feature is off.
      const result = await runOrganizationAgentNotices(new Date());
      if ('skipped' in result) return jsonResponse(result);
      log.info('organization agent notice sweep completed', { ...result });
      return jsonResponse(result);
    } catch {
      log.error('organization agent notice sweep failed');
      return jsonResponse({ error: 'organization notice sweep failed' }, 500);
    }
  },
);
