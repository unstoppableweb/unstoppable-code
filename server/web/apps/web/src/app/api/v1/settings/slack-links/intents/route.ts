import { v1Route } from '@/lib/observability/api-route';
import { handleSlackLinkIntent } from '@/lib/slack/link/settings-routes';

export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'settings/slack-links/intents',
  handleSlackLinkIntent,
);
