import {
  handleBotWebhookRead,
  handleBotWebhookRevoke,
  handleBotWebhookRotate,
} from '@/lib/bot-triggers/webhook-http';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

export const GET = v1Route('settings/bot-webhooks', handleBotWebhookRead);

export const POST = v1Route('settings/bot-webhooks', handleBotWebhookRotate);

export const DELETE = v1Route('settings/bot-webhooks', handleBotWebhookRevoke);
