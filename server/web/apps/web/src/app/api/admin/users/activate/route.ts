import { adminRoute } from '@/lib/observability/api-route';
import { parseAdminBody, requireAdminApi } from '@/lib/admin/route-support';
import {
  activatePendingAccount,
  activatePendingAccountSchema,
  type ActivatePendingAccountOutcome,
} from '@/lib/admin/user-activation-service';
import { isSignUpClosed } from '@/lib/auth/sign-up-policy';
import { loggerFor } from '@/lib/logger';
import { jsonError } from '@/lib/session-user';

const STATUS_BY_OUTCOME: Record<ActivatePendingAccountOutcome, number> = {
  activated: 200,
  already_active: 200,
  not_found: 404,
  not_pending: 409,
  refused_service_account: 409,
  refused_anonymous: 409,
};

function noStore(response: Response): Response {
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

/**
 * Activates one pending account (CAN-8123). Served only under closed sign-up;
 * elsewhere a 404 after the admin guard's 401 and 403, so hosted gains no new
 * way to activate accounts.
 */
export const dynamic = 'force-dynamic';
export const POST = adminRoute(
  'users/activate',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return noStore(auth.response);
    if (!isSignUpClosed()) return noStore(jsonError(404, 'Not found'));
    const parsed = await parseAdminBody(request, activatePendingAccountSchema);
    if (!parsed.ok) return noStore(parsed.response);
    const result = await activatePendingAccount(parsed.data, auth.principal);
    loggerFor('admin:users').info('admin.users.activate', {
      actorId: auth.principal.id,
      via: auth.principal.via,
      outcome: result.outcome,
    });
    return Response.json(result, {
      status: STATUS_BY_OUTCOME[result.outcome],
      headers: { 'Cache-Control': 'no-store' },
    });
  },
);
