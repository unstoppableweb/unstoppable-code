import {
  handleBotWebhookRead,
  handleBotWebhookRevoke,
  handleBotWebhookRotate,
} from '@/lib/bot-triggers/webhook-http';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

// A Bot's webhook URL from its Triggers tab (CAN-10218).
// `account.webhook.bots.read`: the URL while it is the person's and active.
export const GET = v1Route('settings/bot-webhooks', handleBotWebhookRead);

// `account.webhook.bots.rotate`: Create URL and Regenerate.
export const POST = v1Route('settings/bot-webhooks', handleBotWebhookRotate);

// `account.webhook.bots.revoke`: Remove; works with Bot triggers off.
export const DELETE = v1Route('settings/bot-webhooks', handleBotWebhookRevoke);
