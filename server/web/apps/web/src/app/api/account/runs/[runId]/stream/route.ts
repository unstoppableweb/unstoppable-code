import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { loadReadableSharedRunRecord } from '@/lib/runs/run-service';
import { serializeRunError } from '@/lib/runs/run-errors';
import { feedScopeFromOwner } from '@/lib/feed/feed-publish';
import { parseCursor, streamRealtime } from '@/lib/realtime/sse-core';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { RealtimeSubscriberLimitError } from '@/lib/realtime/subscriber-registry';

// SSE must never be statically optimized or buffered by the framework.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ runId: string }>;
}

/**
 * Browser front door for the shared-run real-time stream (CAN-397). Emits only
 * `run.detail` signals for this run; the client refetches the authoritative
 * detail on each. Authenticated via the web session cookie. Unknown / forbidden
 * run and flag-off both surface as 404 so existence is never leaked.
 *
 * The connection deliberately resolves the run through the light
 * `loadReadableSharedRunRecord` — a stream connect must not assemble and
 * decrypt a whole transcript.
 *
 * Note this ships dark until the realtime env gate is enabled (CAN-486): with
 * the gate off, the viewer's manual refresh is the live path, and the desktop
 * poll is the production delivery mechanism.
 */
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
