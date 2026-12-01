import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';
import { loggerFor } from '@/lib/logger';
import {
  purgeCorePendingItems,
  purgeExpiredCloudItems,
  type CloudTrashExpiryCursor,
} from '@/lib/cloud/cloud-trash-purge-service';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;
const log = loggerFor('cloud-trash-purge');
export const POST = internalRoute(
  'cloud/run-trash-purge',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) return jsonError(auth.status, auth.error);
    const deadlineMs = Date.now() + 45_000;
    let purged = 0;
    let coreDeleted = 0;
    let hasMore = false;
    let expiryCursor: CloudTrashExpiryCursor | undefined;
    for (let batch = 0; batch < 4; batch += 1) {
      if (Date.now() >= deadlineMs) {
        hasMore = true;
        break;
      }
      const expired = await purgeExpiredCloudItems({
        limit: 25,
        cursor: expiryCursor,
      });
      expiryCursor = expired.cursor;
      const core = await purgeCorePendingItems({ limit: 25, deadlineMs });
      purged += expired.purged;
      coreDeleted +=
        core.sessionsDeleted + core.sandboxesDeleted + core.worktreesDeleted;
      hasMore = expired.hasMore || core.hasMore;
      if (!hasMore) break;
    }
    log.info('cloud trash purge completed', {
      purged,
      coreDeleted,
      hasMore,
      via: auth.via,
    });
    return Response.json({ purged, coreDeleted, hasMore });
  },
);
