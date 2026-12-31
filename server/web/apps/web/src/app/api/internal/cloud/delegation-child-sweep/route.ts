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
