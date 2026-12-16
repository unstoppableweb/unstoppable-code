import { adminRoute } from '@/lib/observability/api-route';
import { feedScopeFromOwner } from '@/lib/feed/feed-publish';
import { loadReadableSharedPlanRecord } from '@/lib/plans/plan-service';
import { createPlanStreamAccessRevalidator } from '@/lib/plans/plan-stream-access';
import { serializePlanError } from '@/lib/plans/plan-errors';
import { parseCursor, streamRealtime } from '@/lib/realtime/sse-core';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { RealtimeSubscriberLimitError } from '@/lib/realtime/subscriber-registry';
import { requireAdminResourceApiUser } from '@/lib/admin/resource-route-support';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ planId: string }>;
}

export const GET = adminRoute(
  'plans/[planId]/stream',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const user = await requireAdminResourceApiUser(request);
    if (user instanceof Response) return user;
    if (!isRealtimeStreamEnabled()) {
      return Response.json({ error: 'Not found' }, { status: 404 });
    }
    const { planId } = await context.params;

    try {
      const plan = await loadReadableSharedPlanRecord(user, planId, 'admin');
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
          { userId: user.id, scope },
          async () => {
            const refreshed = await requireAdminResourceApiUser(request, {
              fresh: true,
            });
            return refreshed instanceof Response ? null : refreshed;
          },
          'admin',
        ),
      });
    } catch (error) {
      if (error instanceof RealtimeSubscriberLimitError) {
        return Response.json(
          { error: 'Too many realtime subscribers' },
          { status: 429 },
        );
      }
      const response = serializePlanError(error);
      if (response) return response;
      throw error;
    }
  },
);
