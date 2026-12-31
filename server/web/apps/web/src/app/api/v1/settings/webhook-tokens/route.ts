import { v1Route } from '@/lib/observability/api-route';
import {
  handleWebhookTokenCreate,
  handleWebhookTokensRead,
} from '@/lib/messaging-channels/webhook/http';

export const dynamic = 'force-dynamic';

export const GET = v1Route('settings/webhook-tokens', handleWebhookTokensRead);

export const POST = v1Route(
  'settings/webhook-tokens',
  handleWebhookTokenCreate,
);
