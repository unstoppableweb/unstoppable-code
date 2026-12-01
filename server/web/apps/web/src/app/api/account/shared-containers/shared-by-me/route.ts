import { accountRoute } from '@/lib/observability/api-route';
import { respondSharedByMe } from '@/lib/shared-containers/read-responses';

export const GET = accountRoute(
  'shared-containers/shared-by-me',
  respondSharedByMe,
);
