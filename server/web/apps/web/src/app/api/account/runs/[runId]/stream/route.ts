import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { loadReadableSharedRunRecord } from '@/lib/runs/run-service';
import { serializeRunError } from '@/lib/runs/run-errors';
import { feedScopeFromOwner } from '@/lib/feed/feed-publish';
import { parseCursor, streamRealtime } from '@/lib/realtime/sse-core';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { RealtimeSubscriberLimitError } from '@/lib/realtime/subscriber-registry';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ runId: string }>;
}

export const GET = accountRoute(
  'runs/[runId]/stream',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }

    if (!isRealtimeStreamEnabled()) {
      return jsonError(404, 'Not found');
    }

    const user = await getCanopyApiUserForWebSession(request);
    if (!user) {
      return jsonError(401, 'Unauthorized');
    }

    const { runId } = await params;

    try {
      const run = await loadReadableSharedRunRecord(user, runId);
      return streamRealtime({
        scope: feedScopeFromOwner(run),
        cursor: parseCursor(request),
        signal: request.signal,
        eventFilter: {
          type: 'run.detail',
          payloadKey: 'runId',
          payloadValue: run.externalId,
        },
      });
    } catch (error) {
      if (error instanceof RealtimeSubscriberLimitError) {
        return jsonError(429, 'Too many realtime subscribers');
      }
      const runErrorResponse = serializeRunError(error);
      if (runErrorResponse) {
        return runErrorResponse;
      }
      throw error;
    }
  },
);
