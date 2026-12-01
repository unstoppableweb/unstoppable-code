import { verifyCronAuthorization } from '@/lib/billing/cron-auth';
import { runEmailAuthMaintenance } from '@/lib/auth/maintenance';
import { internalRoute } from '@/lib/observability/api-route';

async function runMaintenance(request: Request): Promise<Response> {
  const secret = process.env.AUTH_EMAIL_CRON_SECRET;
  const headers = { 'Cache-Control': 'private, no-store' };
  if (
    !secret ||
    !verifyCronAuthorization(request.headers.get('authorization'), secret)
  ) {
    return Response.json({ error: 'Unauthorized' }, { status: 401, headers });
  }
  await runEmailAuthMaintenance();
  return Response.json({ success: true }, { headers });
}

export const POST = internalRoute('email-auth/run-maintenance', runMaintenance);
