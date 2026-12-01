import { v1Route } from '@/lib/observability/api-route';
import { resolveLinkLanding } from '@/lib/shared-containers/link-service';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ token: string }>;
}

export const GET = v1Route(
  'shared-container-links/[token]',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerV1(request);
    if (user instanceof Response) return user;
    try {
      const { token } = await params;
      const landing = await resolveLinkLanding(token, user);
      if (!landing)
        return Response.json({ error: 'Not found' }, { status: 404 });
      return Response.json(landing);
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
