import { accountRoute } from '@/lib/observability/api-route';
import { respondSharedAutomations } from '@/lib/remote-control/read-responses/marketplace/shared-automations';

export const dynamic = 'force-dynamic';
export const GET = accountRoute(
  'account/automations/shared',
  respondSharedAutomations,
);
