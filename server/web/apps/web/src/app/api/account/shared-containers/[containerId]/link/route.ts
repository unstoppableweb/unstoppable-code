import { accountRoute } from '@/lib/observability/api-route';
import {
  getContainerLink,
  removeContainerLink,
  setContainerLink,
} from '@/lib/shared-containers/link-service';
import {
  authenticateSharedContainerAccount,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';
import { parseSharedContainerLinkAudience } from '@/lib/shared-containers/shared-container-errors';

interface Context {
  params: Promise<{ containerId: string }>;
}

export const GET = accountRoute(
  'shared-containers/[containerId]/link',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerAccount(request);
    if (user instanceof Response) return user;
    try {
      const { containerId } = await params;
      return Response.json(await getContainerLink(user, containerId));
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);

export const PUT = accountRoute(
  'shared-containers/[containerId]/link',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerAccount(request);
    if (user instanceof Response) return user;
    try {
      const { containerId } = await params;
      const audience = parseSharedContainerLinkAudience(await request.json());
      return Response.json(await setContainerLink(user, containerId, audience));
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);

export const DELETE = accountRoute(
  'shared-containers/[containerId]/link',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerAccount(request);
    if (user instanceof Response) return user;
    try {
      const { containerId } = await params;
      await removeContainerLink(user, containerId);
      return new Response(null, { status: 204 });
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
