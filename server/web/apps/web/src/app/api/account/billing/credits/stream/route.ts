import { accountRoute } from '@/lib/observability/api-route';
import {
  billingErrorResponse,
  requireBillingApiEnabled,
} from '@/lib/billing/route-support';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseCursor, streamRealtime } from '@/lib/realtime/sse-core';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { RealtimeSubscriberLimitError } from '@/lib/realtime/subscriber-registry';
import type { TelemetryRollupScope } from '@/lib/telemetry/telemetry-rollup';

// SSE must never be statically optimized or buffered by the framework.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Browser front door for the personal (USER-scoped) AI-credit realtime SSE
 * gateway. Authenticated via the web session cookie and gated on the same
 * billing flag as the sibling `credits/route.ts`, including browser guests.
 * An authenticated user can
 * only ever subscribe to their own credit bucket, so the owner scope is built
 * inline from the session user id (no membership lookup). The `sse-core`
 * FIREWALL gates every DB read through `ownerPredicate(scope)`, so this stream
 * can only ever replay/receive that user's own `credit.pool` events.
 */
export const GET = accountRoute(
  'billing/credits/stream',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!authResult.ok) {
      return authResult.response;
    }

    const disabledResponse = await requireBillingApiEnabled(authResult.user);
    if (disabledResponse) {
      return disabledResponse;
    }

    if (!isRealtimeStreamEnabled()) {
      return jsonError(404, 'Not found');
    }

    const scope: TelemetryRollupScope = {
      kind: 'owner',
      ownerType: 'USER',
      ownerUserId: authResult.user.id,
    };

    try {
      return streamRealtime({
        scope,
        cursor: parseCursor(request),
        signal: request.signal,
        // Narrow to `credit.pool` only. Without this the USER owner bucket would
        // replay/emit every event type it holds (e.g. `plan.detail`) over a route
        // whose contract is credit-balance signals; the type-only filter keeps
        // this endpoint from leaking unrelated realtime events.
        eventFilter: { type: 'credit.pool' },
      });
    } catch (error) {
      if (error instanceof RealtimeSubscriberLimitError) {
        return jsonError(429, 'Too many realtime subscribers');
      }
      return billingErrorResponse(error);
    }
  },
);
