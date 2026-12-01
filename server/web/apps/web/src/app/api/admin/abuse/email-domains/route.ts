import { adminRoute } from '@/lib/observability/api-route';
import { requireAdminApi } from '@/lib/admin/route-support';
import { listAbuseDomains } from '@/lib/admin/abuse-service';
import { parseAbuseDomainsQuery } from '@/lib/admin/abuse-schemas';
import { abuseErrorResponse } from '@/lib/admin/abuse-route-support';
import { loggerFor } from '@/lib/logger';

export const dynamic = 'force-dynamic';
export const GET = adminRoute(
  'abuse/email-domains',
  async (request: Request): Promise<Response> => {
    const now = new Date();
    try {
      const auth = await requireAdminApi(request);
      if (!auth.ok) {
        auth.response.headers.set('Cache-Control', 'no-store');
        return auth.response;
      }
      const query = parseAbuseDomainsQuery(
        new URL(request.url).searchParams,
        now,
      );
      const result = await listAbuseDomains(query);
      loggerFor('admin:abuse').info('admin.abuse.read', {
        actorId: auth.principal.id,
        via: auth.principal.via,
        action: 'abuse/email-domains',
        count: result.domains.length,
      });
      return Response.json(result, {
        headers: { 'Cache-Control': 'no-store' },
      });
    } catch (error) {
      return abuseErrorResponse(error);
    }
  },
);
