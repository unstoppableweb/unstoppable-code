import { v1Route } from '@/lib/observability/api-route';
import { dismissSharedContainerOwnerDeparture } from '@/lib/shared-containers/owner-departure-service';
import { SharedContainerParseError } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';
import { isUuid } from '@/lib/uuid';

export const DELETE = v1Route(
  'shared-containers/owner-departures/[noticeId]',
  async (
    request: Request,
    context: { params: Promise<{ noticeId: string }> },
  ): Promise<Response> => {
    const user = await authenticateSharedContainerV1(request);
    if (user instanceof Response) return user;
    try {
      const { noticeId } = await context.params;
      if (!isUuid(noticeId))
        throw new SharedContainerParseError('noticeId must be a UUID');
      await dismissSharedContainerOwnerDeparture(user, noticeId);
      return new Response(null, { status: 204 });
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
