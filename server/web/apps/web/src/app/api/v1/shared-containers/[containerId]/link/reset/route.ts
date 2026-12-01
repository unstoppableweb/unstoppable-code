import { v1Route } from '@/lib/observability/api-route';
import { resetContainerLink } from '@/lib/shared-containers/link-service';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ containerId: string }>;
}

export const POST = v1Route(
  'shared-containers/[containerId]/link/reset',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerV1(request);
    if (user instanceof Response) return user;
    try {
      const { containerId } = await params;
      return Response.json(await resetContainerLink(user, containerId));
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
