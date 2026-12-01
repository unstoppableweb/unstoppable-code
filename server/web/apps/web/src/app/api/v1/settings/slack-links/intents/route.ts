import { v1Route } from '@/lib/observability/api-route';
import { handleSlackLinkIntent } from '@/lib/slack/link/settings-routes';

export const dynamic = 'force-dynamic';

// `account.slack.link.intent`: a desktop connecting Slack to another of the
// person's computers mints a single-use connect intent for it, then opens the
// signed-in hand-off page (`/slack/connect?intent=…`) with it.
export const POST = v1Route(
  'settings/slack-links/intents',
  handleSlackLinkIntent,
);
