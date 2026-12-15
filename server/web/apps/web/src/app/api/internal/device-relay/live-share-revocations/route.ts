// ---------------------------------------------------------------------------
// The device relay's revoked live-share grants (CAN-10166).
//
// GET /api/internal/device-relay/live-share-revocations
//   Authorization: Bearer <DEVICE_RELAY_REVOCATIONS_SECRET>
//   ?after=<id> for the page after the previous one's `nextAfter`
//
// Pulled by the relay beside its device revocations while its live-share
// switch is on. Same secret and paging as the device list. Though a GET, a
// first page (`after=0`) also writes: it first runs the queued binding
// rechecks (CAN-10177), for at most 2 s (CAN-10197), and may revoke grants.
// ---------------------------------------------------------------------------

import { DEVICE_RELAY_REVOCATIONS_AFTER_PARAM } from '@canopy/protocol/device-relay';
import { verifyCronAuthorization } from '@/lib/billing/cron-auth';
import { readDeviceRelayRevocationsSecret } from '@/lib/device-relay/config';
import { pullLiveShareGrantRevocations } from '@/lib/live-share/live-share-relay';
import { internalRoute } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function errorResponse(status: number, error: string): Response {
  return Response.json(
    { error },
    { status, headers: { 'cache-control': 'no-store' } },
  );
}

export const GET = internalRoute(
  'device-relay/live-share-revocations',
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
    return Response.json(await pullLiveShareGrantRevocations(Number(raw)), {
      headers: { 'cache-control': 'no-store' },
    });
  },
);
