import { v1Route } from '@/lib/observability/api-route';
import { handleTelegramWebhook } from '@/lib/telegram/webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'telegram/webhook',
  async (request: Request): Promise<Response> => handleTelegramWebhook(request),
);
