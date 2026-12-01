import { CLOUD_WORKSPACE_STREAM_FILTER } from '@/lib/cloud/cloud-workspace-realtime-publish';
import { cloudRoute } from '@/lib/observability/api-route';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { parseCursor, streamRealtime } from '@/lib/realtime/sse-core';
import { RealtimeSubscriberLimitError } from '@/lib/realtime/subscriber-registry';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

// SSE must never be statically optimized or buffered by the framework.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * The session user's `cloud.workspace` signals: a chat now exists in one of
 * their cloud workspaces, whoever created it. It also carries their
 * `cloud.attention` signals: a cloud chat waits on their answer (CAN-5656). Scoped to the user the way
 * `GET /api/cloud/workspaces` lists workspaces (guests included), so nobody
 * learns of another user's chats; the gateway reads only that user's bucket.
 */
export const GET = cloudRoute(
  'workspaces/stream',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!auth.ok) return auth.response;
    if (!isRealtimeStreamEnabled()) return jsonError(404, 'Not found');
    try {
      return streamRealtime({
        scope: { kind: 'owner', ownerType: 'USER', ownerUserId: auth.user.id },
        cursor: parseCursor(request),
        signal: request.signal,
        eventFilter: CLOUD_WORKSPACE_STREAM_FILTER,
      });
    } catch (error) {
      if (error instanceof RealtimeSubscriberLimitError) {
        return jsonError(429, 'Too many realtime subscribers');
      }
      throw error;
    }
  },
);
