import { v1Route } from '@/lib/observability/api-route';
import {
  getContainerLink,
  removeContainerLink,
  setContainerLink,
} from '@/lib/shared-containers/link-service';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';
import { parseSharedContainerLinkAudience } from '@/lib/shared-containers/shared-container-errors';

interface Context {
  params: Promise<{ containerId: string }>;
}

export const GET = v1Route(
  'shared-containers/[containerId]/link',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerV1(request);
    if (user instanceof Response) return user;
    try {
      const { containerId } = await params;
      return Response.json(await getContainerLink(user, containerId));
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);

export const PUT = v1Route(
  'shared-containers/[containerId]/link',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerV1(request);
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

export const DELETE = v1Route(
  'shared-containers/[containerId]/link',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerV1(request);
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
