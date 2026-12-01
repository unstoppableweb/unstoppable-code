// ---------------------------------------------------------------------------
// Delegation child sweep trigger (CAN-6298, cloud delegation contract 6.4).
//
// POST /api/internal/cloud/delegation-child-sweep
//   Authorization: Bearer <CANOPY_BILLING_CRON_SECRET | admin csk_ API key>
//
// Every minute from its own CronJob. Adopts delegated child rows whose Core
// child was activated and closes and archives the rest, through
// `sweepDelegatedChildRows`. Reuses the billing cron secret, and is not gated
// on the managed delegation flag: rows only exist where the flag opened, and
// one left behind must still be closed after the flag turns off.
// ---------------------------------------------------------------------------

import { isAgenticCoreConfigured } from '@/lib/agentic-core/config';
import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { sweepDelegatedChildRows } from '@/lib/cloud/cloud-delegated-children';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const log = loggerFor('cloud/delegation-child-sweep');

export const POST = internalRoute(
  'cloud/delegation-child-sweep',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) return jsonError(auth.status, auth.error);
    if (!isAgenticCoreConfigured()) {
      return Response.json({
        adopted: 0,
        archived: 0,
        skipped: 0,
        hasMore: false,
      });
    }
    const result = await sweepDelegatedChildRows();
    if (auth.via === 'admin') {
      log.info('delegation child sweep triggered manually by admin', {
        adminExternalId: auth.adminExternalId,
        ...result,
      });
    }
    return Response.json(result);
  },
);
