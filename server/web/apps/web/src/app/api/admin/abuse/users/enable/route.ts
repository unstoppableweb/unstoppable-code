import { adminRoute } from '@/lib/observability/api-route';
import { requireAdminApi, parseAdminBody } from '@/lib/admin/route-support';
import { enableAbuseUsers } from '@/lib/admin/abuse-service';
import {
  abuseEnableSchema,
  normalizeAbuseKey,
} from '@/lib/admin/abuse-schemas';
import { abuseErrorResponse } from '@/lib/admin/abuse-route-support';
import { readIdempotencyKey } from '@/lib/billing/idempotency';

export const dynamic = 'force-dynamic';
export const POST = adminRoute(
  'abuse/users/enable',
  async (request: Request): Promise<Response> => {
    try {
      const auth = await requireAdminApi(request);
      if (!auth.ok) {
        auth.response.headers.set('Cache-Control', 'no-store');
        return auth.response;
      }
      const key = normalizeAbuseKey(readIdempotencyKey(request));
      const parsed = await parseAdminBody(request, abuseEnableSchema);
      if (!parsed.ok) {
        parsed.response.headers.set('Cache-Control', 'no-store');
        return parsed.response;
      }
      return Response.json(
        await enableAbuseUsers(parsed.data, auth.principal, key),
        { headers: { 'Cache-Control': 'no-store' } },
      );
    } catch (error) {
      return abuseErrorResponse(error);
    }
  },
);
