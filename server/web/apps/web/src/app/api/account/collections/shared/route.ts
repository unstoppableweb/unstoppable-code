import { accountRoute } from '@/lib/observability/api-route';
import { respondSharedCollections } from '@/lib/remote-control/read-responses/marketplace/shared-collections';

export const dynamic = 'force-dynamic';
export const GET = accountRoute(
  'account/collections/shared',
  respondSharedCollections,
);
