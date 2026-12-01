import type { ListSharedContainersResponse } from '@canopy/protocol/shared-containers';
import {
  listSharedByMe,
  listSharedWithMe,
} from '@/lib/shared-containers/container-service';
import {
  authenticateSharedContainerAccount,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';
import { parseSharedContainerList } from '@/lib/shared-containers/shared-container-errors';

/**
 * `GET /api/account/shared-containers/shared-with-me`. The route handler and
 * the server-rendered first screen share this responder, so the read has one
 * authorization path and one reader.
 */
export async function respondSharedWithMe(request: Request): Promise<Response> {
  const user = await authenticateSharedContainerAccount(request);
  if (user instanceof Response) return user;
  try {
    const { organizationId, ...pageOptions } =
      parseSharedContainerList(request);
    const page = await listSharedWithMe(user, organizationId, pageOptions);
    const body: ListSharedContainersResponse = {
      containers: page.items,
      nextCursor: page.nextCursor,
    };
    return Response.json(body);
  } catch (error) {
    return sharedContainerErrorResponse(error);
  }
}

/** `GET /api/account/shared-containers/shared-by-me`; see `respondSharedWithMe`. */
export async function respondSharedByMe(request: Request): Promise<Response> {
  const user = await authenticateSharedContainerAccount(request);
  if (user instanceof Response) return user;
  try {
    const { organizationId, ...pageOptions } =
      parseSharedContainerList(request);
    const page = await listSharedByMe(user, organizationId, pageOptions);
    const body: ListSharedContainersResponse = {
      containers: page.items,
      nextCursor: page.nextCursor,
    };
    return Response.json(body);
  } catch (error) {
    return sharedContainerErrorResponse(error);
  }
}
