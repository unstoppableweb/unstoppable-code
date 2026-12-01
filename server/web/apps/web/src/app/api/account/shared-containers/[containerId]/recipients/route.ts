import { accountRoute } from '@/lib/observability/api-route';
import type { ListSharedContainerRecipientsResponse } from '@canopy/protocol/shared-containers';
import { listContainerRecipients } from '@/lib/shared-containers/grant-service';
import { parseSharedContainerList } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerAccount,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ containerId: string }>;
}
export const GET = accountRoute(
  'shared-containers/[containerId]/recipients',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerAccount(request);
    if (user instanceof Response) return user;
    try {
      const { containerId } = await params;
      const { organizationId, ...pageOptions } =
        parseSharedContainerList(request);
      const page = await listContainerRecipients(
        user,
        organizationId,
        containerId,
        pageOptions,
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
