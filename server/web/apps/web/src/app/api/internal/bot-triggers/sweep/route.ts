import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { runBotTriggerOutboxSweep } from '@/lib/linear-app/delivery';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 55;

const log = loggerFor('bot-triggers/sweep');

/**
 * Expires and prunes queued Bot trigger events and delivers the rest to
 * computers that are online (CAN-10230); called every minute by the
 * `bot-trigger-sweep` CronJob. Needs no Linear secret: an unconfigured
 * deployment has nothing queued.
 */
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
      // The name only: a Prisma message can quote ids or ciphertext.
      log.error('Bot trigger sweep failed', {
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      return jsonError(500, 'bot trigger sweep failed');
    }
  },
);
