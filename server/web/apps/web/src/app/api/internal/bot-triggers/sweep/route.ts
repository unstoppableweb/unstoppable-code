import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { runBotTriggerOutboxSweep } from '@/lib/linear-app/delivery';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 55;

const log = loggerFor('bot-triggers/sweep');

export const POST = internalRoute(
  'bot-triggers/sweep',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) return jsonError(auth.status, auth.error);
    try {
      const totals = await runBotTriggerOutboxSweep();
      log.info('Bot trigger sweep completed', { ...totals });
      return Response.json(totals);
    } catch (error) {
      log.error('Bot trigger sweep failed', {
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      return jsonError(500, 'bot trigger sweep failed');
    }
  },
);
