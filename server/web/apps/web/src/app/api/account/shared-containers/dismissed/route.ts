import { accountRoute } from '@/lib/observability/api-route';
import type { ListDismissedSharedContainersResponse } from '@canopy/protocol/shared-containers';
import { listDismissedWithMe } from '@/lib/shared-containers/container-service';
import { parseSharedContainerList } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerAccount,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

export const GET = accountRoute(
  'shared-containers/dismissed',
  async (request: Request) => {
    const user = await authenticateSharedContainerAccount(request);
    if (user instanceof Response) return user;
    try {
      const { organizationId, ...pageOptions } =
        parseSharedContainerList(request);
      const page = await listDismissedWithMe(user, organizationId, pageOptions);
      const body: ListDismissedSharedContainersResponse = {
        containers: page.items,
        nextCursor: page.nextCursor,
      };
      return Response.json(body);
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
