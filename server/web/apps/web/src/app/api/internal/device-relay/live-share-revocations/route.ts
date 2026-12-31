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
