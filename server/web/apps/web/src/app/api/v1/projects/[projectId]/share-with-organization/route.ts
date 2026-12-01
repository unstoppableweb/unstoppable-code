import { v1Route } from '@/lib/observability/api-route';
import {
  readMemberProjectSharingRoute,
  shareMemberProjectRoute,
} from '@/lib/teams/organization-operation-routes';

export const GET = v1Route(
  'projects/[projectId]/share-with-organization',
  readMemberProjectSharingRoute,
);
export const POST = v1Route(
  'projects/[projectId]/share-with-organization',
  shareMemberProjectRoute,
);
