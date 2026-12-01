import { v1Route } from '@/lib/observability/api-route';
import {
  organizationOperationRoute,
  organizationInviteStatusRoute,
} from '@/lib/teams/organization-operation-routes';
export const GET = v1Route(
  'organizations/[orgId]/invites',
  organizationInviteStatusRoute,
);
export const POST = v1Route(
  'organizations/[orgId]/invites',
  organizationOperationRoute('bearer', 'invite'),
);
