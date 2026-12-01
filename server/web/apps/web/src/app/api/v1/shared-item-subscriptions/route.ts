import {
  parseSharedItemInstallRemoval,
  parseSharedItemInstallUpsert,
} from '@canopy/protocol/shared-item-subscriptions';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';
import {
  applyRemoval,
  applyUpsert,
  type SharedItemSubscriptionOutcome,
} from '@/lib/shared-item-updates/subscription-service';
import { parseJsonBody } from '@/lib/teams/route-support';

export const dynamic = 'force-dynamic';

// Desktop bearer-key surface that records which shared items an account has
// installed, so web can email the installer when the owner ships an update.
// PUT registers one install source, DELETE removes one. Both answer 200 with a
// per-item `SharedItemSubscriptionItemResult`; 401 unauthenticated, 403 guest,
// 400 for a body the protocol parser rejects.

const MAX_BODY_BYTES = 16 * 1024;

function respond<T>(outcome: SharedItemSubscriptionOutcome<T>): Response {
  return outcome.ok
    ? Response.json(outcome.value)
    : Response.json({ error: outcome.error }, { status: outcome.status });
}

export const PUT = v1Route(
  'shared-item-subscriptions',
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
    const upsert = parseSharedItemInstallUpsert(parsed.body);
    if (upsert === null) {
      return Response.json({ error: 'Invalid install' }, { status: 400 });
    }
    return respond(await applyUpsert(authResult.user, upsert));
  },
);

export const DELETE = v1Route(
  'shared-item-subscriptions',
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
    const removal = parseSharedItemInstallRemoval(parsed.body);
    if (removal === null) {
      return Response.json({ error: 'Invalid removal' }, { status: 400 });
    }
    return respond(await applyRemoval(authResult.user, removal));
  },
);
