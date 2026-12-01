import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { errorLogFields } from '@/lib/slack/response';
import { runSlackEventSweepPasses } from '@/lib/slack/event-sweep';
import { jsonError } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 55;

const log = loggerFor('slack/event-sweep');

/**
 * Recovers, expires and deletes recorded Slack mentions (CAN-7605); called
 * every minute by the `slack-event-sweep` CronJob. Works without the Slack
 * signing secret: it only needs the table.
 */
export const POST = internalRoute(
  'slack/events/sweep',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) return jsonError(auth.status, auth.error);

    try {
      const totals = await runSlackEventSweepPasses();
      log.info('Slack event sweep completed', { ...totals });
      return Response.json(totals);
    } catch (error) {
      // Name and code only: a Prisma message can quote ciphertext or ids.
      log.error('Slack event sweep failed', errorLogFields(error));
      return jsonError(500, 'slack event sweep failed');
    }
  },
);
