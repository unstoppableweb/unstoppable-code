import { healthRoute } from '@/lib/observability/api-route';

export const GET = healthRoute('health', async (): Promise<Response> =>
  Response.json(
    { ok: true, commit: process.env.COMMIT_SHA?.trim() || null },
    {
      headers: {
        'Cache-Control': 'no-store',
      },
    },
  ),
);
