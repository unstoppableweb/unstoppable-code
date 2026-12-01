import { publicRoute } from '@/lib/observability/api-route';

export const GET = publicRoute(
  'health',
  async (): Promise<Response> =>
    Response.json(
      { ok: true, commit: process.env.COMMIT_SHA?.trim() || null },
      {
        headers: {
          'Cache-Control': 'no-store',
        },
      },
    ),
);
