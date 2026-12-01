import { v1Route } from '@/lib/observability/api-route';
import { createContainerLink } from '@/lib/shared-containers/link-service';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';
import { parseCreateSharedContainerLinkRequest } from '@/lib/shared-containers/shared-container-errors';

export const PUT = v1Route(
  'shared-containers/link',
  async (request: Request) => {
    const user = await authenticateSharedContainerV1(request);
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
