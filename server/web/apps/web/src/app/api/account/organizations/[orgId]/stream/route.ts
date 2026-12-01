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

// SSE must never be statically optimized or buffered by the framework.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

/**
 * Browser front door for the real-time SSE gateway. Authenticated via the web
 * session cookie. Mirrors the team activity feed route; non-member / unknown
 * org and flag-off both surface as 404 so membership is never leaked.
 */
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
        // CAN-2311 — authorization here is otherwise evaluated once, at
        // connect. Without this re-check an org that loses `teams` keeps
        // receiving its activity feed on every already-open connection, which
        // makes "no grace period" false for exactly the users who were
        // watching when it lapsed.
        // Memoized per connection: the full re-resolve is deliberately reused
        // (so the mid-stream predicate cannot drift from the connect-time one),
        // and the memo keeps that from costing a full entitlements read on
        // every tick. Only affirmative answers are cached, so a lapse still
        // closes the stream on the tick that observes it.
        revalidate: createFeedScopeRevalidator(
          authResult.user.id,
          orgId,
          teamId,
          undefined,
          scope,
        ),
        // Owner-scope buckets are shared across event families, so a
        // resource-scoped `plan.detail` / `run.detail` signal lands in the same
        // bucket as the feed cards. The feed client only listens for the
        // `feed.item` named event, so this is bucket hygiene (less wire noise,
        // no payloads sent to subscribers that ignore them), matching the
        // credits stream precedent.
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
