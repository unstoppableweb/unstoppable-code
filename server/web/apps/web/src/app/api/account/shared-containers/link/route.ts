import { accountRoute } from '@/lib/observability/api-route';
import { createContainerLink } from '@/lib/shared-containers/link-service';
import {
  authenticateSharedContainerAccount,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';
import { parseCreateSharedContainerLinkRequest } from '@/lib/shared-containers/shared-container-errors';

export const PUT = accountRoute(
  'shared-containers/link',
  async (request: Request) => {
    const user = await authenticateSharedContainerAccount(request);
    if (user instanceof Response) return user;
    try {
      return Response.json(
        await createContainerLink(
          user,
          parseCreateSharedContainerLinkRequest(await request.json()),
        ),
      );
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
