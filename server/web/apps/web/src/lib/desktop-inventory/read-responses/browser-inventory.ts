import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { isDeviceId } from '@canopy/protocol/device-relay';
import {
  DESKTOP_INVENTORY_KINDS,
  MAX_DESKTOP_INVENTORY_CLIENT_DEVICE_ID_LENGTH,
  isDesktopInventoryKind,
  type DesktopInventoryKind,
} from '@canopy/protocol/desktop-inventory';
import { requireBrandForRequest } from '@/lib/brand';
import {
  decodeDesktopInventoryReadCursor,
  readDesktopInventory,
} from '@/lib/desktop-inventory/desktop-inventory-service';
import { jsonError } from '@/lib/remote-control/api';
import { isRemoteControlEntitledForBrowserUser } from '@/lib/remote-control-entitlement';
import { getCurrentSessionUser } from '@/lib/session-user';

/**
 * `GET /api/account/desktop-inventory` (CAN-6037).
 *
 * Browser read of the synced desktop inventory. Cookie-session auth and the
 * Remote Control entitlement (CAN-5986: rollout flags and relay config are
 * no longer part of it; the inventory is a credential-free projection).
 * Query: repeatable `kind` (defaults to every kind), optional `deviceId` (an
 * install ID), optional `relayDeviceId` (the selected computer's relay
 * device, CAN-7441; never together with `deviceId`), and optional `cursor`
 * (a previous response's `nextCursor`, which pins the continuation to the
 * device it was issued for and wins over `relayDeviceId`) to continue a
 * truncated read. Device resolution lives in the service (explicit →
 * selected computer's relay device → most recently synced).
 *
 * The route handler and the server-rendered first screen share this responder,
 * so the read has one authorization path and one reader.
 */
export async function respondBrowserDesktopInventory(
  request: Request,
): Promise<Response> {
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;

  const authResult = await getCurrentSessionUser(request);
  if (!authResult.ok) {
    return authResult.response;
  }
  if (!(await isRemoteControlEntitledForBrowserUser(authResult.user))) {
    return jsonError(404, `${REMOTE_CONTROL_LABEL} is not available.`);
  }

  const searchParams = new URL(request.url).searchParams;
  const requestedKinds = searchParams.getAll('kind');
  const kinds: DesktopInventoryKind[] = [];
  for (const kind of requestedKinds) {
    if (!isDesktopInventoryKind(kind)) {
      return jsonError(400, `Unknown inventory kind "${kind}".`);
    }
    if (!kinds.includes(kind)) kinds.push(kind);
  }
  const deviceId = searchParams.get('deviceId');
  if (
    deviceId !== null &&
    (deviceId.trim().length === 0 ||
      deviceId.length > MAX_DESKTOP_INVENTORY_CLIENT_DEVICE_ID_LENGTH)
  ) {
    return jsonError(400, 'Invalid deviceId.');
  }
  // Only an absent parameter means "no computer named": an empty value is
  // rejected like any other malformed one.
  const relayDeviceId = searchParams.get('relayDeviceId');
  if (relayDeviceId !== null && deviceId !== null) {
    return jsonError(400, 'Send deviceId or relayDeviceId, not both.');
  }
  if (relayDeviceId !== null && !isDeviceId(relayDeviceId)) {
    return jsonError(400, 'Invalid relayDeviceId.');
  }

  const rawCursor = searchParams.get('cursor');
  const cursor =
    rawCursor !== null ? decodeDesktopInventoryReadCursor(rawCursor) : null;
  if (rawCursor !== null && cursor === null) {
    return jsonError(400, 'Invalid cursor.');
  }
  if (cursor && deviceId !== null && cursor.clientDeviceId !== deviceId) {
    return jsonError(400, 'Cursor was issued for another device.');
  }

  const response = await readDesktopInventory({
    userId: authResult.user.id,
    ...(deviceId !== null ? { clientDeviceId: deviceId } : {}),
    ...(relayDeviceId !== null ? { relayDeviceId } : {}),
    kinds: kinds.length > 0 ? kinds : DESKTOP_INVENTORY_KINDS,
    ...(cursor ? { cursor } : {}),
  });
  return Response.json(response, { headers: { 'cache-control': 'no-store' } });
}
