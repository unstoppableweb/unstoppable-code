import { accountRoute } from '@/lib/observability/api-route';
import { resetContainerLink } from '@/lib/shared-containers/link-service';
import {
  authenticateSharedContainerAccount,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ containerId: string }>;
}

export const POST = accountRoute(
  'shared-containers/[containerId]/link/reset',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerAccount(request);
    if (user instanceof Response) return user;
    try {
      const { containerId } = await params;
      return Response.json(await resetContainerLink(user, containerId));
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
