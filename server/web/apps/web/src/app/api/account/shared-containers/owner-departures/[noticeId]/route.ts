import { OWNER_DEPARTURE_ACCOUNT_HEADER } from '@/lib/shared-containers/owner-departure-account';
import { jsonError } from '@/lib/session-user';
import { accountRoute } from '@/lib/observability/api-route';
import { dismissSharedContainerOwnerDeparture } from '@/lib/shared-containers/owner-departure-service';
import { SharedContainerParseError } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerAccount,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';
import { isUuid } from '@/lib/uuid';

export const DELETE = accountRoute(
  'shared-containers/owner-departures/[noticeId]',
  async (
    request: Request,
    context: { params: Promise<{ noticeId: string }> },
  ): Promise<Response> => {
    const user = await authenticateSharedContainerAccount(request, {
      disableCookieCache: true,
    });
    if (user instanceof Response) return user;
    if (
      user.isAnonymous ||
      request.headers.get(OWNER_DEPARTURE_ACCOUNT_HEADER) !== user.externalId
    ) {
      return jsonError(403, 'Account changed');
    }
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
