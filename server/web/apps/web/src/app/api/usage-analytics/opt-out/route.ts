import { publicRoute } from '@/lib/observability/api-route';
import { recordOptOutPing } from '@/lib/usage-analytics/opt-out-ping';

export const dynamic = 'force-dynamic';

/**
 * Anonymous daily "Usage analytics is off" ping (CAN-6069).
 *
 * Public and unauthenticated: no session, cookie, brand or account is read, and
 * the body is exactly `{ reason, channel }`
 * (`@canopy/protocol/usage-analytics-optout`). Always 204 by design, like the
 * download beacon: a beacon never surfaces an error to the app. Invalid and
 * rate-limited requests are dropped without touching the counter.
 */
export const POST = publicRoute(
  'usage-analytics/opt-out',
  async (request: Request): Promise<Response> => {
    await recordOptOutPing(request);
    return new Response(null, { status: 204 });
  },
);
