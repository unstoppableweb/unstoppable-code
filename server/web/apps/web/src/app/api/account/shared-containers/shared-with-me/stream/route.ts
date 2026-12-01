import { accountRoute } from '@/lib/observability/api-route';
import { parseCursor, streamRealtime } from '@/lib/realtime/sse-core';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { RealtimeSubscriberLimitError } from '@/lib/realtime/subscriber-registry';
import { createSharedWithMeAccessRevalidator } from '@/lib/shared-containers/container-auth';
import {
  authenticateSharedContainerAccount,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';
import { jsonError } from '@/lib/session-user';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const GET = accountRoute(
  'shared-containers/shared-with-me/stream',
  async (request: Request) => {
    const user = await authenticateSharedContainerAccount(request);
    if (user instanceof Response) return user;
    if (!isRealtimeStreamEnabled()) return jsonError(404, 'Not found');
    try {
      return streamRealtime({
        scope: { kind: 'owner', ownerType: 'USER', ownerUserId: user.id },
        cursor: parseCursor(request),
        signal: request.signal,
        eventFilter: { type: 'sharedcontainer.detail' },
        revalidate: createSharedWithMeAccessRevalidator(user.id, async () => {
          const refreshed = await authenticateSharedContainerAccount(request, {
            disableCookieCache: true,
          });
          return refreshed instanceof Response ? null : refreshed;
        }),
      });
    } catch (error) {
      if (error instanceof RealtimeSubscriberLimitError) {
        return jsonError(429, 'Too many realtime subscribers');
      }
      return sharedContainerErrorResponse(error);
    }
  },
);
