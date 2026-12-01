import { OWNER_DEPARTURE_ACCOUNT_HEADER } from '@/lib/shared-containers/owner-departure-account';
import { jsonError } from '@/lib/session-user';
import { accountRoute } from '@/lib/observability/api-route';
import { listSharedContainerOwnerDepartures } from '@/lib/shared-containers/owner-departure-service';
import { parseOwnerDepartureOrganizationId } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerAccount,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';
import type { ListSharedContainerOwnerDeparturesResponse } from '@canopy/protocol/shared-containers';

export const GET = accountRoute(
  'shared-containers/owner-departures',
  async (request: Request): Promise<Response> => {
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
      const organizationId = parseOwnerDepartureOrganizationId(request);
      const body: ListSharedContainerOwnerDeparturesResponse = {
        notices: await listSharedContainerOwnerDepartures(user, {
          organizationId,
          surface: 'account',
        }),
      };
      return Response.json(body, {
        headers: {
          'Cache-Control': 'private, no-store',
          [OWNER_DEPARTURE_ACCOUNT_HEADER]: user.externalId,
        },
      });
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
