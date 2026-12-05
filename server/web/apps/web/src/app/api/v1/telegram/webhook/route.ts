// The hosted Telegram bot's webhook (CAN-9005). Telegram's secret header is
// the authentication: no session, API key or origin check applies, and the
// handler reads the body itself. See `lib/telegram/webhook.ts`.

import { v1Route } from '@/lib/observability/api-route';
import { handleTelegramWebhook } from '@/lib/telegram/webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'telegram/webhook',
  async (request: Request): Promise<Response> => handleTelegramWebhook(request),
);
