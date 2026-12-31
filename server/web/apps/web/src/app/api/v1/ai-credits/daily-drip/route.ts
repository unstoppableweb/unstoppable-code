import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

function notFound(): Response {
  return Response.json(
    { error: 'Not found' },
    { status: 404, headers: { 'Cache-Control': 'no-store' } },
  );
}

export const GET = v1Route(
  'ai-credits/daily-drip',
  async (): Promise<Response> => notFound(),
);

export const PUT = v1Route(
  'ai-credits/daily-drip',
  async (): Promise<Response> => notFound(),
);
