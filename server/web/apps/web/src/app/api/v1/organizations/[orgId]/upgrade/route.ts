import { v1Route } from '@/lib/observability/api-route';
import { organizationOperationRoute } from '@/lib/teams/organization-operation-routes';
export const POST = v1Route(
  'organizations/[orgId]/upgrade',
  organizationOperationRoute('bearer', 'upgrade'),
);
