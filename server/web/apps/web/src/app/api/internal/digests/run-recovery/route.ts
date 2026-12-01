import { annotateRequestError } from '@/lib/observability/request-context';
import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { runDigestRecoveryPasses } from '@/lib/digests/digest-recovery-service';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 55;

const log = loggerFor('digests/run-recovery');

export const POST = internalRoute(
  'digests/run-recovery',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) return jsonError(auth.status, auth.error);

    try {
      const { terminalized, republished, hasMore } =
        await runDigestRecoveryPasses();
      log.info('digest recovery completed', {
        terminalized,
        republished,
        hasMore,
      });
      return Response.json({ terminalized, republished, hasMore });
    } catch (error) {
      // The route wrapper logs the cause once, on the terminal request line.
      annotateRequestError(error);
      return jsonError(500, 'digest recovery failed');
    }
  },
);
