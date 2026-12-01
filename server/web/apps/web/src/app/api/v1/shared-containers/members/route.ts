import { v1Route } from '@/lib/observability/api-route';
import type { SearchSharedContainerMembersResponse } from '@canopy/protocol/shared-containers';
import { searchActiveOrganizationMembers } from '@/lib/shared-containers/grant-service';
import { parseMemberSearch } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

export const GET = v1Route(
  'shared-containers/members',
  async (request: Request) => {
    const user = await authenticateSharedContainerV1(request);
    if (user instanceof Response) return user;
    try {
      const input = parseMemberSearch(request);
      const body: SearchSharedContainerMembersResponse = {
        members: await searchActiveOrganizationMembers(
          user,
          input.organizationId,
          input.query,
          input.limit,
          input.teamId,
        ),
      };
      return Response.json(body);
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
