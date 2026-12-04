// Daily totals of new desktop installs (CAN-8393), called by the
// desktop-install-daily-counts CronJob shortly after 00:00 UTC.

import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { runDesktopInstallDailyCounts } from '@/lib/install-counts/daily-counts';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const log = loggerFor('install-counts/run-daily-counts');

export const POST = internalRoute(
  'install-counts/run-daily-counts',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) return jsonError(auth.status, auth.error);

    const { written } = await runDesktopInstallDailyCounts();
    log.info('desktop install daily counts written', {
      written,
      via: auth.via,
    });
    return Response.json({ written });
  },
);
