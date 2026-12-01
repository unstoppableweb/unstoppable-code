import { accountRoute } from '@/lib/observability/api-route';
import { respondSharedPipelines } from '@/lib/remote-control/read-responses/marketplace/shared-pipelines';

export const dynamic = 'force-dynamic';
export const GET = accountRoute(
  'account/pipelines/shared',
  respondSharedPipelines,
);
