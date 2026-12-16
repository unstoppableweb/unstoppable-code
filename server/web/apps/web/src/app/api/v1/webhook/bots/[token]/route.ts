// A Bot's webhook URL (CAN-10218): the token in the path is the only
// authentication; no session, API key or origin check applies. See
// `lib/bot-triggers/webhook.ts`.

import { handleBotWebhookCall } from '@/lib/bot-triggers/webhook-http';
import { v1Route } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'webhook/bots/[token]',
  async (
    request: Request,
    { params }: { params: Promise<{ token: string }> },
  ): Promise<Response> => handleBotWebhookCall(request, (await params).token),
);
