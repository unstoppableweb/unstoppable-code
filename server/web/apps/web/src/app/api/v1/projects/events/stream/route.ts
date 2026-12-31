import { v1Route } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { parseCursor, streamRealtime } from '@/lib/realtime/sse-core';
import { RealtimeSubscriberLimitError } from '@/lib/realtime/subscriber-registry';
import { requireProjectIdentityApiUser } from '@/lib/tracked-workspaces/project-identity/route-support';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const GET = v1Route(
  'projects/events/stream',
  async (request: Request): Promise<Response> => {
    const auth = await requireProjectIdentityApiUser(request, 'read');
    if (!auth.ok) return auth.response;
    if (!isRealtimeStreamEnabled()) return jsonError(404, 'Not found');
    try {
      return streamRealtime({
        scope: { kind: 'owner', ownerType: 'USER', ownerUserId: auth.user.id },
        cursor: parseCursor(request),
        signal: request.signal,
        eventFilter: { type: 'project.lifecycle' },
      });
    } catch (error) {
      if (error instanceof RealtimeSubscriberLimitError)
        return jsonError(429, 'Too many realtime subscribers');
      throw error;
    }
  },
);
