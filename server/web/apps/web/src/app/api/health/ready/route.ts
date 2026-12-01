import { probeDatabaseReadiness } from '@/lib/prisma';
import { publicRoute } from '@/lib/observability/api-route';

export const GET = publicRoute('health/ready', async (): Promise<Response> => {
  const failure = await probeDatabaseReadiness();
  // A saturated pool is busy, not down. Failing it takes every replica out of
  // rotation at once; only a dead or unreachable database fails readiness.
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
