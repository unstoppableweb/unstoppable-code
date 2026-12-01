import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { loadReadableSharedPlanRecord } from '@/lib/plans/plan-service';
import { serializePlanError } from '@/lib/plans/plan-errors';
import { feedScopeFromOwner } from '@/lib/feed/feed-publish';
import { parseCursor, streamRealtime } from '@/lib/realtime/sse-core';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { RealtimeSubscriberLimitError } from '@/lib/realtime/subscriber-registry';

// SSE must never be statically optimized or buffered by the framework.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ planId: string }>;
}

/**
 * Browser front door for the shared-plan real-time stream (CAN-394). Emits only
 * `plan.detail` signals for this plan; the client refetches the authoritative
 * detail on each. Authenticated via the web session cookie. Unknown / forbidden
 * plan and flag-off both surface as 404 so existence is never leaked.
 */
export const GET = accountRoute(
  'plans/[planId]/stream',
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

    const { planId } = await params;

    try {
      const plan = await loadReadableSharedPlanRecord(user, planId);
      return streamRealtime({
        scope: feedScopeFromOwner(plan),
        cursor: parseCursor(request),
        signal: request.signal,
        eventFilter: {
          type: 'plan.detail',
          payloadKey: 'planId',
          payloadValue: plan.externalId,
        },
      });
    } catch (error) {
      if (error instanceof RealtimeSubscriberLimitError) {
        return jsonError(429, 'Too many realtime subscribers');
      }
      const planErrorResponse = serializePlanError(error);
      if (planErrorResponse) {
        return planErrorResponse;
      }
      throw error;
    }
  },
);
