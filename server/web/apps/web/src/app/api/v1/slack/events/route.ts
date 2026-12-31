import { v1Route } from '@/lib/observability/api-route';
import { receiveSlackEvent } from '@/lib/slack/events';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'slack/events',
  async (request: Request): Promise<Response> => receiveSlackEvent(request),
);
