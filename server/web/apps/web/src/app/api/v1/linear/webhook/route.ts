import { receiveLinearWebhook } from '@/lib/linear-app/receiver';
import { v1Route } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'linear/webhook',
  async (request: Request): Promise<Response> => receiveLinearWebhook(request),
);
