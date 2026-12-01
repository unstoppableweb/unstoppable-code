import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

// Retired by CAN-4762: daily free credits are going away, and shipped desktops
// map a 404 from this path to "unavailable" and hide their opt-in controls.
// Both methods answer 404 before auth or body parsing, so an expired token
// gets the same answer. The explicit handlers keep the path from falling
// through to an HTML 404; CAN-4771 removed the grant but keeps this route for
// shipped desktops.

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
