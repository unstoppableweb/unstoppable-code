import { cloudRoute } from '@/lib/observability/api-route';
import { respondCloudCapabilityCatalog } from '@/lib/cloud/read-responses/capability-catalog';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const GET = cloudRoute(
  'capabilities/catalog',
  respondCloudCapabilityCatalog,
);
