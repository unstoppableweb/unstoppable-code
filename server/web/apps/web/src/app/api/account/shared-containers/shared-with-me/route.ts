import { accountRoute } from '@/lib/observability/api-route';
import { respondSharedWithMe } from '@/lib/shared-containers/read-responses';

export const GET = accountRoute(
  'shared-containers/shared-with-me',
  respondSharedWithMe,
);
