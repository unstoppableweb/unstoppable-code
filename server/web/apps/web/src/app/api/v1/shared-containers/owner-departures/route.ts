import { v1Route } from '@/lib/observability/api-route';
import { listSharedContainerOwnerDepartures } from '@/lib/shared-containers/owner-departure-service';
import { parseOwnerDepartureOrganizationId } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';
import type { ListSharedContainerOwnerDeparturesResponse } from '@canopy/protocol/shared-containers';

export const GET = v1Route(
  'shared-containers/owner-departures',
  async (request: Request): Promise<Response> => {
    const user = await authenticateSharedContainerV1(request);
    if (user instanceof Response) return user;
    try {
      const organizationId = parseOwnerDepartureOrganizationId(request);
      const body: ListSharedContainerOwnerDeparturesResponse = {
        notices: await listSharedContainerOwnerDepartures(user, {
          organizationId,
          surface: 'desktop',
        }),
      };
      return Response.json(body, {
        headers: { 'Cache-Control': 'private, no-store' },
      });
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
