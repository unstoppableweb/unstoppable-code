import { accountRoute } from '@/lib/observability/api-route';
import { organizationOperationRoute } from '@/lib/teams/organization-operation-routes';
export const POST = accountRoute(
  'organizations/[orgId]/upgrade',
  organizationOperationRoute('session', 'upgrade'),
);
