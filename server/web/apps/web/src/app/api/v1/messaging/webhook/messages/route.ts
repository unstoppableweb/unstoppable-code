import { v1Route } from '@/lib/observability/api-route';
import { handleWebhookSend } from '@/lib/messaging-channels/webhook/http';

export const dynamic = 'force-dynamic';

export const POST = v1Route('messaging/webhook/messages', handleWebhookSend);
