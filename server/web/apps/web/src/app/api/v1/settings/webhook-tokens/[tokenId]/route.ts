import { v1Route } from '@/lib/observability/api-route';
import { handleWebhookTokenRevoke } from '@/lib/messaging-channels/webhook/http';

export const dynamic = 'force-dynamic';

// `account.webhook.tokens.revoke` (CAN-9006): stops the token at once.
export const DELETE = v1Route(
  'settings/webhook-tokens/[tokenId]',
  async (
    request: Request,
    { params }: { params: Promise<{ tokenId: string }> },
  ): Promise<Response> =>
    handleWebhookTokenRevoke(request, (await params).tokenId),
);
