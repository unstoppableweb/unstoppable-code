import { v1Route } from '@/lib/observability/api-route';
import { handleWebhookStatus } from '@/lib/messaging-channels/webhook/http';

export const dynamic = 'force-dynamic';

// One webhook message's state and answer (CAN-9006), for the token that sent it.
export const GET = v1Route(
  'messaging/webhook/messages/[messageId]',
  async (
    request: Request,
    { params }: { params: Promise<{ messageId: string }> },
  ): Promise<Response> =>
    handleWebhookStatus(request, (await params).messageId),
);
