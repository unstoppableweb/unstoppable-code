import { v1Route } from '@/lib/observability/api-route';
import type { ListSharedContainerRecipientsResponse } from '@canopy/protocol/shared-containers';
import { listContainerRecipients } from '@/lib/shared-containers/grant-service';
import { parseSharedContainerList } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ containerId: string }>;
}
export const GET = v1Route(
  'shared-containers/[containerId]/recipients',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerV1(request);
    if (user instanceof Response) return user;
    try {
      const { containerId } = await params;
      const { organizationId, ...pageOptions } =
        parseSharedContainerList(request);
      const page = await listContainerRecipients(
        user,
        organizationId,
        containerId,
        { ...pageOptions, surface: 'desktop' },
      );
      const body: ListSharedContainerRecipientsResponse = {
        recipients: page.items,
        nextCursor: page.nextCursor,
      };
      return Response.json(body);
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
