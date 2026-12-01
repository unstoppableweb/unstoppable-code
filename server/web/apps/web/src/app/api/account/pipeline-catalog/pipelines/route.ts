import { accountRoute } from '@/lib/observability/api-route';
import { respondCuratedPipelines } from '@/lib/remote-control/read-responses/marketplace/curated-pipelines';

export const dynamic = 'force-dynamic';
export const GET = accountRoute(
  'account/pipeline-catalog/pipelines',
  respondCuratedPipelines,
);
