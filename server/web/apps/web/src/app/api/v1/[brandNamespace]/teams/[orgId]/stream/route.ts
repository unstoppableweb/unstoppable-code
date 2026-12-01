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

// SSE must never be statically optimized or buffered by the framework.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ brandNamespace: string; orgId: string }>;
}

/**
 * Desktop front door for the real-time SSE gateway. Authenticated via a Bearer
 * API key. Converges on the same `streamRealtime` core as the browser door once
 * a `TelemetryRollupScope` is resolved. Non-member / unknown org and flag-off
 * both surface as 404 so membership is never leaked.
 */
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
        // See the account feed stream: owner buckets are shared across event
        // families, so narrow to feed cards and keep the bucket clean.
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
