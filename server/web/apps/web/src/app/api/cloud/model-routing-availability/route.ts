import { cloudRoute } from '@/lib/observability/api-route';
import { respondModelRoutingAvailability } from '@/lib/cloud/read-responses/model-routing-availability';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export type { CloudModelRoutingAvailabilityState } from '@/lib/cloud/read-responses/model-routing-availability';

export const GET = cloudRoute(
  'model-routing-availability',
  respondModelRoutingAvailability,
);
