// ---------------------------------------------------------------------------
// The device relay's computer-connected notice (CAN-10425).
//
// POST /api/internal/device-relay/computer-connected
//   Authorization: Bearer <DEVICE_RELAY_REVOCATIONS_SECRET>
//   { "userIds": ["42", ...] }
//
// Sent by the relay when controllable computers register, so Bot trigger
// events queued while they were away are delivered now instead of at the
// next minute sweep. Answers before the passes run; a pass only sends what
// the account's queue, link and lease allow, so a repeated notice is
// harmless. Refused while the secret is unset.
// ---------------------------------------------------------------------------

import { after } from 'next/server';
import { DeviceRelayComputerConnectedRequestSchema } from '@canopy/protocol/device-relay';
import { verifyCronAuthorization } from '@/lib/billing/cron-auth';
import { readDeviceRelayRevocationsSecret } from '@/lib/device-relay/config';
import { wakeBotTriggersOnReconnect } from '@/lib/linear-app/delivery';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** A full batch of 256-character ids, with room for JSON. */
const MAX_BODY_CHARACTERS = 256 * 1024;
/** Web account ids (Postgres `int`); anything else names no account here. */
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
            // The name only: a Prisma message can quote ids.
            log.warn('Bot trigger reconnect wake failed', {
              errorName: error instanceof Error ? error.name : 'unknown',
            });
          }
        });
      } catch {
        // Nothing was scheduled; the sweep delivers instead.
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
