import {
  parseSharedItemSubscriptionBatch,
  type SharedItemSubscriptionBatchResult,
} from '@canopy/protocol/shared-item-subscriptions';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';
import { applyBatch } from '@/lib/shared-item-updates/subscription-service';
import { parseJsonBody } from '@/lib/teams/route-support';

export const dynamic = 'force-dynamic';

// Desktop bearer-key batch for install registration, used by the desktop
// outbox flush and the one-time backfill. Answers 200 with one result per
// item in input order; 401 unauthenticated, 403 guest, 400 for a malformed
// body or a batch over `MAX_SHARED_ITEM_BATCH_SIZE`.

/** Comfortably above a full batch of maximal entries. */
const MAX_BODY_BYTES = 512 * 1024;

export const POST = v1Route(
  'shared-item-subscriptions/batch',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return Response.json(
        { error: authResult.error },
        { status: authResult.status },
      );
    }
    const parsed = await parseJsonBody(request, { maxBytes: MAX_BODY_BYTES });
    if (!parsed.ok) return parsed.response;
    const batch = parseSharedItemSubscriptionBatch(parsed.body);
    if (batch === null) {
      return Response.json({ error: 'Invalid batch' }, { status: 400 });
    }
    const outcome = await applyBatch(authResult.user, batch);
    if (!outcome.ok) {
      return Response.json(
        { error: outcome.error },
        { status: outcome.status },
      );
    }
    const result: SharedItemSubscriptionBatchResult = outcome.value;
    return Response.json(result);
  },
);
