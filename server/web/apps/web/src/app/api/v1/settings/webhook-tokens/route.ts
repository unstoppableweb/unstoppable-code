import { v1Route } from '@/lib/observability/api-route';
import {
  handleWebhookTokenCreate,
  handleWebhookTokensRead,
} from '@/lib/messaging-channels/webhook/http';

export const dynamic = 'force-dynamic';

// Settings → Connections → Webhook (CAN-9006): `account.webhook.tokens.read`.
export const GET = v1Route('settings/webhook-tokens', handleWebhookTokensRead);

// `account.webhook.tokens.create`: the token's value is in this answer only.
export const POST = v1Route(
  'settings/webhook-tokens',
  handleWebhookTokenCreate,
);
