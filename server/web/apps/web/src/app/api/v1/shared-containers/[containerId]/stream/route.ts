import { v1Route } from '@/lib/observability/api-route';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';
import { optionalOrganizationId } from '@/lib/shared-containers/shared-container-errors';
import {
  createContainerAccessRevalidator,
  resolveContainerAccess,
} from '@/lib/shared-containers/container-auth';
import { parseCursor, streamRealtime } from '@/lib/realtime/sse-core';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { RealtimeSubscriberLimitError } from '@/lib/realtime/subscriber-registry';
import { jsonError } from '@/lib/session-user';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
interface Context {
  params: Promise<{ containerId: string }>;
}

export const GET = v1Route(
  'shared-containers/[containerId]/stream',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerV1(request);
    if (user instanceof Response) return user;
    if (!isRealtimeStreamEnabled()) return jsonError(404, 'Not found');
    try {
      const organizationId = optionalOrganizationId(request);
      const { containerId } = await params;
      const access = await resolveContainerAccess(
        user,
        containerId,
        organizationId,
      );
      if (access.isOwner) return jsonError(404, 'Not found');
      const canonicalContainerId = access.container.externalId;
      return streamRealtime({
        scope: { kind: 'owner', ownerType: 'USER', ownerUserId: user.id },
        cursor: parseCursor(request),
        signal: request.signal,
        eventFilter: {
          type: 'sharedcontainer.detail',
          payloadKey: 'containerId',
          payloadValue: canonicalContainerId,
        },
        revalidate: createContainerAccessRevalidator(
          user.id,
          organizationId,
          canonicalContainerId,
          async () => {
            const refreshed = await authenticateSharedContainerV1(request);
            return !(refreshed instanceof Response) && refreshed.id === user.id;
          },
        ),
      });
    } catch (error) {
      if (error instanceof RealtimeSubscriberLimitError)
        return jsonError(429, 'Too many realtime subscribers');
      return sharedContainerErrorResponse(error);
    }
  },
);
