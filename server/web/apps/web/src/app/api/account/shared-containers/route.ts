import { accountRoute } from '@/lib/observability/api-route';
import type { CreateSharedContainerGrantResponse } from '@canopy/protocol/shared-containers';
import { parseJsonBody } from '@/lib/teams/route-support';
import { createContainerGrant } from '@/lib/shared-containers/grant-service';
import { parseCreateRequest } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerAccount,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

export const POST = accountRoute(
  'shared-containers',
  async (request: Request) => {
    const user = await authenticateSharedContainerAccount(request);
    if (user instanceof Response) return user;
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) return parsed.response;
    try {
      const body: CreateSharedContainerGrantResponse =
        await createContainerGrant(user, parseCreateRequest(parsed.body));
      return Response.json(body, { status: 201 });
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
