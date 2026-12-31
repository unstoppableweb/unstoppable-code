import { v1Route } from '@/lib/observability/api-route';
import { handleWebhookStatus } from '@/lib/messaging-channels/webhook/http';

export const dynamic = 'force-dynamic';

export const GET = v1Route(
  'messaging/webhook/messages/[messageId]',
  async (
    request: Request,
    { params }: { params: Promise<{ messageId: string }> },
  ): Promise<Response> =>
    handleWebhookStatus(request, (await params).messageId),
);
