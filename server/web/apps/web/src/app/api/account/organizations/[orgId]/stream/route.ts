import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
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
  params: Promise<{ orgId: string }>;
}

export const GET = accountRoute(
  'organizations/[orgId]/stream',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }

    if (!isRealtimeStreamEnabled()) {
      return jsonError(404, 'Not found');
    }

    const { orgId } = await params;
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
