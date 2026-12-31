import { probeDatabaseReadiness } from '@/lib/prisma';
import { healthRoute } from '@/lib/observability/api-route';

export const GET = healthRoute('health/ready', async (): Promise<Response> => {
  const failure = await probeDatabaseReadiness();
  const ready =
    failure === undefined ||
    failure.classification === 'database_pool_exhausted';

  return Response.json(
    { ok: ready },
    {
      status: ready ? 200 : 503,
      headers: { 'Cache-Control': 'no-store' },
    },
  );
});
