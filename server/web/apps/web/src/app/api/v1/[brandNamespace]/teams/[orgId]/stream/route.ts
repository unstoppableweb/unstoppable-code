import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';
import { teamErrorResponse } from '@/lib/teams/route-support';
import {
  createFeedScopeRevalidator,
  resolveFeedScope,
} from '@/lib/feed/feed-scope';
import { parseCursor, streamRealtime } from '@/lib/realtime/sse-core';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { RealtimeSubscriberLimitError } from '@/lib/realtime/subscriber-registry';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ brandNamespace: string; orgId: string }>;
}

export const GET = v1Route(
  '[brandNamespace]/teams/[orgId]/stream',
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

    const { orgId } = await context.params;
    const teamId = new URL(request.url).searchParams.get('teamId');

    try {
      const scope = await resolveFeedScope(authResult.user.id, orgId, teamId);
      return streamRealtime({
        scope,
        cursor: parseCursor(request),
        signal: request.signal,
        revalidate: createFeedScopeRevalidator(
          authResult.user.id,
          orgId,
          teamId,
          undefined,
          scope,
        ),
        eventFilter: { type: 'feed.item' },
      });
    } catch (error) {
      if (error instanceof RealtimeSubscriberLimitError) {
        return jsonError(429, 'Too many realtime subscribers');
      }
      return teamErrorResponse(error);
    }
  },
);
