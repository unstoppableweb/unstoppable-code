import { publicRoute } from '@/lib/observability/api-route';
import { recordOptOutPing } from '@/lib/usage-analytics/opt-out-ping';

export const dynamic = 'force-dynamic';

export const POST = publicRoute(
  'usage-analytics/opt-out',
  async (request: Request): Promise<Response> => {
    await recordOptOutPing(request);
    return new Response(null, { status: 204 });
  },
);
