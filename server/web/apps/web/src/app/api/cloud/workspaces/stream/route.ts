import { CLOUD_WORKSPACE_STREAM_FILTER } from '@/lib/cloud/cloud-workspace-realtime-publish';
import { cloudRoute } from '@/lib/observability/api-route';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { parseCursor, streamRealtime } from '@/lib/realtime/sse-core';
import { RealtimeSubscriberLimitError } from '@/lib/realtime/subscriber-registry';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const GET = cloudRoute(
  'workspaces/stream',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentSessionUser(request);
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
