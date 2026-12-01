import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { runCompletedRunSweep } from '@/lib/push/completed-run-sweep';
import { jsonError } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const log = loggerFor('push/run-attention-sweep');

export const POST = internalRoute(
  'push/run-attention-sweep',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) {
      return jsonError(auth.status, auth.error);
    }
    if (auth.via === 'admin') {
      log.info('run attention sweep triggered manually by admin', {
        adminExternalId: auth.adminExternalId,
      });
    }
    try {
      const result = await runCompletedRunSweep();
      log.info('run attention sweep completed', { ...result });
      return Response.json(result);
    } catch (error) {
      log.error('run attention sweep failed', { error });
      return jsonError(500, 'run attention sweep failed');
    }
  },
);
