import { v1Route } from '@/lib/observability/api-route';
import { handleSlackLinksRead } from '@/lib/slack/link/settings-routes';

export const dynamic = 'force-dynamic';

// Account → Integrations → Slack (CAN-7606): `account.slack.link.read`.
export const GET = v1Route('settings/slack-links', handleSlackLinksRead);
