import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';
import { pruneExpiredOwnerDepartureNotices } from '@/lib/shared-containers/owner-departure-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const log = loggerFor('shared-containers/prune-owner-departure-notices');

// This URL is separate from artifact GC so an older pod rejects the request
// during rollout or rollback instead of falling back to artifact deletion.
export const POST = internalRoute(
  'shared-containers/prune-owner-departure-notices',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) return jsonError(auth.status, auth.error);
    try {
      const result = await pruneExpiredOwnerDepartureNotices({
        batchSize: 500,
      });
      log.info('Expired owner departure notices pruned', { ...result });
      return Response.json(result);
    } catch (error) {
      log.error('Owner departure notice pruning failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return jsonError(500, 'Owner departure notice pruning failed');
    }
  },
);
