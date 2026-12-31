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

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const GET = accountRoute(
  'billing/credits/stream',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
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
