import { v1Route } from '@/lib/observability/api-route';
import { handleWebhookSend } from '@/lib/messaging-channels/webhook/http';

export const dynamic = 'force-dynamic';

// The personal webhook's send (CAN-9006), authenticated by a webhook token.
export const POST = v1Route('messaging/webhook/messages', handleWebhookSend);
