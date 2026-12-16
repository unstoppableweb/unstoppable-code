import { v1Route } from '@/lib/observability/api-route';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { jsonError } from '@/lib/session-user';
import { loadReadableSharedPlanRecord } from '@/lib/plans/plan-service';
import { createPlanStreamAccessRevalidator } from '@/lib/plans/plan-stream-access';
import { serializePlanError } from '@/lib/plans/plan-errors';
import { feedScopeFromOwner } from '@/lib/feed/feed-publish';
import { parseCursor, streamRealtime } from '@/lib/realtime/sse-core';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { RealtimeSubscriberLimitError } from '@/lib/realtime/subscriber-registry';

// SSE must never be statically optimized or buffered by the framework.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ brandNamespace: string; planId: string }>;
}

/**
 * Desktop front door for the shared-plan real-time stream (CAN-394).
 * Authenticated via a Bearer API key, mirroring the team feed desktop stream.
 * Emits only `plan.detail` signals for this plan; the desktop owner refetches
 * via the existing pull on each. Unknown / forbidden plan and flag-off both
 * surface as 404 so existence is never leaked.
 */
export const GET = v1Route(
  '[brandNamespace]/plans/[planId]/stream',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const brand = await requireBrandForRoute(request, context.params);
    if (brand instanceof Response) {
      return brand;
    }

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    if (!isRealtimeStreamEnabled()) {
      return jsonError(404, 'Not found');
    }

    const { planId } = await context.params;

    try {
      const plan = await loadReadableSharedPlanRecord(authResult.user, planId);
      const scope = feedScopeFromOwner(plan);
      return streamRealtime({
        scope,
        cursor: parseCursor(request),
        signal: request.signal,
        eventFilter: {
          type: 'plan.detail',
          payloadKey: 'planId',
          payloadValue: plan.externalId,
        },
        // Access is otherwise checked only at connect (CAN-9502).
        revalidate: createPlanStreamAccessRevalidator(
          planId,
          { userId: authResult.user.id, scope },
          async () => {
            const refreshed = await getCurrentCanopyApiUser(request, {
              fresh: true,
            });
            if (refreshed.ok) return refreshed.user;
            // Throttled, not refused: withhold this delivery and keep the stream.
            if (refreshed.status === 429) throw new Error(refreshed.error);
            return null;
          },
        ),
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
