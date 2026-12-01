// Retention sweep for turn-feedback comments (CAN-1521).
//
// Scrubs comment ciphertext past its 90-day deadline while leaving the rating,
// the reason, and the technical metadata in place — those are the aggregate
// signal and are kept indefinitely. There is no object storage in this feature,
// so this DB sweep is the whole of retention: no paired bucket lifecycle rule
// exists or is needed.

import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { runTurnFeedbackRetention } from '@/lib/feedback/turn-feedback-service';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const log = loggerFor('feedback/run-turn-feedback-retention');

export const POST = internalRoute(
  'feedback/run-turn-feedback-retention',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) {
      return jsonError(auth.status, auth.error);
    }

    if (auth.via === 'admin') {
      log.info('turn feedback retention sweep triggered manually by admin', {
        adminExternalId: auth.adminExternalId,
      });
    }

    // `runTurnFeedbackRetention` drains in bounded batches; a `hasMore: true`
    // response tells the operator (and the next run) that more remains.
    const result = await runTurnFeedbackRetention();
    if (!result.ok) {
      log.error('turn feedback retention sweep failed', {
        error: result.error,
        scrubbedBeforeFailure: result.scrubbedBeforeFailure,
      });
      return jsonError(result.status, result.error);
    }

    const { scrubbed, hasMore } = result;
    log.info('turn feedback retention sweep completed', { scrubbed, hasMore });
    return Response.json({ scrubbed, hasMore });
  },
);
