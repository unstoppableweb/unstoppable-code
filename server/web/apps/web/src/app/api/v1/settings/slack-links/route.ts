import { v1Route } from '@/lib/observability/api-route';
import { handleSlackLinksRead } from '@/lib/slack/link/settings-routes';

export const dynamic = 'force-dynamic';

export const GET = v1Route('settings/slack-links', handleSlackLinksRead);
