import { adminRoute } from '@/lib/observability/api-route';
import { requireAdminApi } from '@/lib/admin/route-support';
import {
  listPendingAccounts,
  parsePendingAccountsQuery,
  PendingAccountsQueryError,
  type PendingAccountsQuery,
} from '@/lib/admin/user-activation-service';
import { isSignUpClosed } from '@/lib/auth/sign-up-policy';
import { jsonError } from '@/lib/session-user';

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

function noStore(response: Response): Response {
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

/**
 * Pending accounts an admin can activate (CAN-8123). Served only under closed
 * sign-up; elsewhere a 404 after the admin guard's 401 and 403.
 */
export const dynamic = 'force-dynamic';
export const GET = adminRoute(
  'users/pending',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return noStore(auth.response);
    if (!isSignUpClosed()) return noStore(jsonError(404, 'Not found'));
    let query: PendingAccountsQuery;
    try {
      query = parsePendingAccountsQuery(new URL(request.url).searchParams);
    } catch (error) {
      if (error instanceof PendingAccountsQueryError)
        return noStore(jsonError(400, error.message));
      throw error;
    }
    return Response.json(await listPendingAccounts(query), {
      headers: NO_STORE,
    });
  },
);
