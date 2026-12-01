import { v1Route } from '@/lib/observability/api-route';
import type { CreateSharedContainerGrantResponse } from '@canopy/protocol/shared-containers';
import { parseJsonBody } from '@/lib/teams/route-support';
import { createContainerGrant } from '@/lib/shared-containers/grant-service';
import { parseCreateRequest } from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

export const POST = v1Route('shared-containers', async (request: Request) => {
  const user = await authenticateSharedContainerV1(request);
  if (user instanceof Response) return user;
  const parsed = await parseJsonBody(request);
  if (!parsed.ok) return parsed.response;
  try {
    const body: CreateSharedContainerGrantResponse = await createContainerGrant(
      user,
      parseCreateRequest(parsed.body),
      'desktop',
    );
    return Response.json(body, { status: 201 });
  } catch (error) {
    return sharedContainerErrorResponse(error);
  }
});
