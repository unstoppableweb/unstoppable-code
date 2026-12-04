// ---------------------------------------------------------------------------
// The device relay's revoked-token list (CAN-7468).
//
// GET /api/internal/device-relay/revocations
//   Authorization: Bearer <DEVICE_RELAY_REVOCATIONS_SECRET>
//   ?after=<id> for the page after the previous one's `nextAfter`
//
// Pulled by the relay at start and every 10 s. Refused while the secret is
// unset, so the list stays off until both sides are configured.
// ---------------------------------------------------------------------------

import { DEVICE_RELAY_REVOCATIONS_AFTER_PARAM } from '@canopy/protocol/device-relay';
import { verifyCronAuthorization } from '@/lib/billing/cron-auth';
import { readDeviceRelayRevocationsSecret } from '@/lib/device-relay/config';
import { pullDeviceRelayRevocations } from '@/lib/device-relay/revocations';
import { internalRoute } from '@/lib/observability/api-route';

export const runtime = 'nodejs';

function errorResponse(status: number, error: string): Response {
  return Response.json(
    { error },
    { status, headers: { 'cache-control': 'no-store' } },
  );
}
export const dynamic = 'force-dynamic';

export const GET = internalRoute(
  'device-relay/revocations',
  async (request: Request): Promise<Response> => {
    const secret = readDeviceRelayRevocationsSecret();
    if (secret === null)
      return errorResponse(503, 'Device relay revocations are not configured.');
    if (!verifyCronAuthorization(request.headers.get('authorization'), secret))
      return errorResponse(401, 'Unauthorized');
    const raw =
      new URL(request.url).searchParams.get(
        DEVICE_RELAY_REVOCATIONS_AFTER_PARAM,
      ) ?? '0';
    if (!/^\d{1,15}$/.test(raw))
      return errorResponse(400, 'Invalid page cursor.');
    return Response.json(await pullDeviceRelayRevocations(Number(raw)), {
      headers: { 'cache-control': 'no-store' },
    });
  },
);
