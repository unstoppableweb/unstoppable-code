import { accountRoute } from '@/lib/observability/api-route';
import { respondCuratedBotTemplates } from '@/lib/remote-control/read-responses/marketplace/curated-bot-templates';

export const dynamic = 'force-dynamic';
export const GET = accountRoute(
  'account/bot-template-catalog/templates',
  respondCuratedBotTemplates,
);
