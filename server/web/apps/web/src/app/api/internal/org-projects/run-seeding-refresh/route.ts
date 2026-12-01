// ---------------------------------------------------------------------------
// Internal scheduled refresh of seeded organization projects (CAN-3413).
//
// POST /api/internal/org-projects/run-seeding-refresh
//   Authorization: Bearer <CANOPY_BILLING_CRON_SECRET | admin csk_ API key>
//   Body (optional JSON): { afterOrganizationId?: positive integer }
//
// Invoked daily by the `orgProjectSeedingRefreshCron` CronJob, which
// re-POSTs with the returned `nextCursor` while the response reports
// `"hasMore":true`. An ADMIN user may also trigger it with
// their own `csk_` API key. Thin transport adapter over
// `runOrganizationProjectRefresh`
// (`lib/tracked-workspaces/organization-project-refresh.ts`).
//
// Reuses the internal cron bearer `CANOPY_BILLING_CRON_SECRET` through
// `authorizeBillingCronRequest`, like the other internal jobs; no new secret.
// The `canopy-shared-org-projects-enabled` rollout flag is evaluated per
// organization inside the job, so the route itself is not flag-gated; the
// CronJob's `enabled` value is the deployment off switch.
// ---------------------------------------------------------------------------

import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';
import { runOrganizationProjectRefresh } from '@/lib/tracked-workspaces/organization-project-refresh';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// Advisory only in this app's self-hosted standalone runtime (`maxDuration` is
// enforced by Vercel, not `next start`). The real ceilings are layered in the
// Helm chart: the job's 120s budget per call < curl --max-time <
// CronJob activeDeadlineSeconds.
export const maxDuration = 300;

const log = loggerFor('org-projects/run-seeding-refresh');

/** The cursor from the optional JSON body; anything invalid starts over. */
async function parseCursor(request: Request): Promise<number> {
  let body: unknown = null;
  try {
    const text = await request.text();
    body = text ? JSON.parse(text) : null;
  } catch {
    return 0;
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return 0;
  }
  const record: Record<string, unknown> = { ...body };
  const cursor = record.afterOrganizationId;
  return typeof cursor === 'number' && Number.isInteger(cursor) && cursor > 0
    ? cursor
    : 0;
}

export const POST = internalRoute(
  'org-projects/run-seeding-refresh',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) {
      return jsonError(auth.status, auth.error);
    }
    if (auth.via === 'admin') {
      log.info('organization project seeding refresh triggered by admin', {
        adminExternalId: auth.adminExternalId,
      });
    }
    const afterOrganizationId = await parseCursor(request);
    try {
      return Response.json(
        await runOrganizationProjectRefresh({ afterOrganizationId }),
      );
    } catch (error) {
      log.error('organization project seeding refresh failed', { error });
      return jsonError(500, 'organization project seeding refresh failed');
    }
  },
);
