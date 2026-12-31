import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';
import { runOrganizationProjectRefresh } from '@/lib/tracked-workspaces/organization-project-refresh';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const log = loggerFor('org-projects/run-seeding-refresh');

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
