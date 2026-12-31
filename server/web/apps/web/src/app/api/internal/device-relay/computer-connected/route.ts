import { after } from 'next/server';
import { DeviceRelayComputerConnectedRequestSchema } from '@canopy/protocol/device-relay';
import { verifyCronAuthorization } from '@/lib/billing/cron-auth';
import { readDeviceRelayRevocationsSecret } from '@/lib/device-relay/config';
import { wakeBotTriggersOnReconnect } from '@/lib/linear-app/delivery';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_CHARACTERS = 256 * 1024;
const ACCOUNT_ID = /^\d{1,10}$/;
const MAX_ACCOUNT_ID = 2_147_483_647;

const log = loggerFor('device-relay/computer-connected');

function errorResponse(status: number, error: string): Response {
  return Response.json(
    { error },
    { status, headers: { 'cache-control': 'no-store' } },
  );
}

export const POST = internalRoute(
  'device-relay/computer-connected',
  async (request: Request): Promise<Response> => {
    const secret = readDeviceRelayRevocationsSecret();
    if (secret === null)
      return errorResponse(503, 'Device relay notices are not configured.');
    if (!verifyCronAuthorization(request.headers.get('authorization'), secret))
      return errorResponse(401, 'Unauthorized');
    const text = await request.text();
    if (text.length > MAX_BODY_CHARACTERS)
      return errorResponse(413, 'Notice too large.');
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return errorResponse(400, 'Invalid notice.');
    }
    const parsed = DeviceRelayComputerConnectedRequestSchema.safeParse(body);
    if (!parsed.success) return errorResponse(400, 'Invalid notice.');
    const userIds = parsed.data.userIds
      .filter((id) => ACCOUNT_ID.test(id))
      .map(Number)
      .filter((id) => id <= MAX_ACCOUNT_ID);
    if (userIds.length > 0) {
      try {
        after(async () => {
          try {
            await wakeBotTriggersOnReconnect(userIds);
          } catch (error) {
            log.warn('Bot trigger reconnect wake failed', {
              errorName: error instanceof Error ? error.name : 'unknown',
            });
          }
        });
      } catch {
        log.warn('Bot trigger reconnect wake unscheduled', {
          count: userIds.length,
        });
      }
    }
    return Response.json(
      { accepted: userIds.length },
      { status: 202, headers: { 'cache-control': 'no-store' } },
    );
  },
);
