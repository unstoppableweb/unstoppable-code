import { v1Route } from '@/lib/observability/api-route';
import type { ListSharedContainersResponse } from '@canopy/protocol/shared-containers';
import { listSharedByMe } from '@/lib/shared-containers/container-service';
import { parseSharedContainerOwnerList } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

export const GET = v1Route(
  'shared-containers/shared-by-me',
  async (request: Request) => {
    const user = await authenticateSharedContainerV1(request);
    if (user instanceof Response) return user;
    try {
      const { organizationId, ...pageOptions } =
        parseSharedContainerOwnerList(request);
      const page = await listSharedByMe(user, organizationId, {
        ...pageOptions,
        surface: 'desktop',
      });
      const body: ListSharedContainersResponse = {
        containers: page.items,
        nextCursor: page.nextCursor,
      };
      return Response.json(body);
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
