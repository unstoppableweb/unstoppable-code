import { v1Route } from '@/lib/observability/api-route';
import { claimContainerLink } from '@/lib/shared-containers/link-service';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ token: string }>;
}

export const POST = v1Route(
  'shared-container-links/[token]/claim',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerV1(request);
    if (user instanceof Response) return user;
    try {
      const { token } = await params;
      return Response.json(await claimContainerLink(user, token));
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
