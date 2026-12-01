import { MEMORY_SYNC_REALTIME_EVENT_TYPE } from '@canopy/protocol/memory-sync';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { isMemorySyncEnabledForApiUser } from '@/lib/feature-flags/memory-sync';
import { memorySyncError } from '@/lib/memory-sync/errors';
import { handleMemorySyncRequest } from '@/lib/memory-sync/route-support';
import { v1Route } from '@/lib/observability/api-route';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { parseCursor, streamRealtime } from '@/lib/realtime/sse-core';
import { RealtimeSubscriberLimitError } from '@/lib/realtime/subscriber-registry';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * The `memory.scope` nudge stream for the caller's own account: refetch
 * signals only, never memory content.
 */
export const GET = v1Route(
  'memory-sync/stream',
  async (request: Request): Promise<Response> =>
    handleMemorySyncRequest(request, async ({ user }) => {
      if (!isRealtimeStreamEnabled()) {
        return Response.json({ error: 'Not found' }, { status: 404 });
      }
      try {
        return streamRealtime({
          scope: { kind: 'owner', ownerType: 'USER', ownerUserId: user.id },
          cursor: parseCursor(request),
          signal: request.signal,
          eventFilter: { type: MEMORY_SYNC_REALTIME_EVENT_TYPE },
          revalidate: async (): Promise<boolean> => {
            const current = await getCurrentCanopyApiUser(request);
            return (
              current.ok &&
              current.user.id === user.id &&
              (await isMemorySyncEnabledForApiUser(current.user))
            );
          },
        });
      } catch (error) {
        if (error instanceof RealtimeSubscriberLimitError) {
          throw memorySyncError('memory_rate_limited', {
            message: 'Too many memory sync streams are open.',
            retryAfterMs: 60_000,
          });
        }
        throw error;
      }
    }),
);
