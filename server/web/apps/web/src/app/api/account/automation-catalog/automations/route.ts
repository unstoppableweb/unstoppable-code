import { accountRoute } from '@/lib/observability/api-route';
import { respondCuratedAutomations } from '@/lib/remote-control/read-responses/marketplace/curated-automations';

export const dynamic = 'force-dynamic';
export const GET = accountRoute(
  'account/automation-catalog/automations',
  respondCuratedAutomations,
);
