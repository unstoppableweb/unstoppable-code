/**
 * `/api/v1/[brandNamespace]/desktop-inventory/documents` (CAN-2830).
 *
 * `PUT`: desktop → cloud push of synced inventory documents. `GET`: the
 * manifest (identities + hashes) the cloud holds for one device, which the
 * desktop reads after a restart or identity change to seed its accepted-hash
 * record. Both use API-key auth and the Remote Control entitlement, the same
 * gate the browser inventory read uses, so a device can only sync inventory
 * the web is allowed to show (CAN-6037, CAN-5986).
 *
 * `DELETE`: removes this caller's documents for one device when the user
 * turns inventory sync off on that desktop (CAN-5986). Auth and brand only,
 * no entitlement check, so a user who lost the plan can still remove their
 * data. Idempotent: a repeat call answers `{ deleted: 0 }`.
 */
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import {
  MAX_DESKTOP_INVENTORY_CLIENT_DEVICE_ID_LENGTH,
  MAX_DESKTOP_INVENTORY_REQUEST_BYTES,
  parseDesktopInventorySyncRequest,
  type DesktopInventoryDeleteResponse,
} from '@canopy/protocol/desktop-inventory';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { isRemoteControlEntitledForApiUser } from '@/lib/remote-control-entitlement';
import { jsonError } from '@/lib/remote-control/api';
import {
  RequestBodyTooLargeError,
  readBoundedRequestText,
} from '@/lib/read-bounded-request-text';
import {
  deleteDesktopInventoryDocuments,
  listDesktopInventoryManifest,
  syncDesktopInventoryDocuments,
} from '@/lib/desktop-inventory/desktop-inventory-service';

interface RouteContext {
  params: Promise<{ brandNamespace: string }>;
}

/** The `clientDeviceId` query parameter, or `null` when missing or invalid. */
function readClientDeviceId(request: Request): string | null {
  const clientDeviceId = new URL(request.url).searchParams.get(
    'clientDeviceId',
  );
  if (
    clientDeviceId === null ||
    clientDeviceId.trim().length === 0 ||
    clientDeviceId.length > MAX_DESKTOP_INVENTORY_CLIENT_DEVICE_ID_LENGTH
  ) {
    return null;
  }
  return clientDeviceId;
}

export const PUT = v1Route(
  '[brandNamespace]/desktop-inventory/documents',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }
    if (!(await isRemoteControlEntitledForApiUser(authResult.user))) {
      return jsonError(403, `${REMOTE_CONTROL_LABEL} is disabled.`);
    }

    let bodyText: string;
    try {
      bodyText = await readBoundedRequestText(
        request,
        MAX_DESKTOP_INVENTORY_REQUEST_BYTES,
      );
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        return jsonError(413, 'Inventory sync payload is too large.');
      }
      throw error;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      return jsonError(400, 'Request body must be valid JSON.');
    }
    const parsed = parseDesktopInventorySyncRequest(body);
    if (!parsed.ok) {
      return jsonError(400, parsed.error);
    }

    const result = await syncDesktopInventoryDocuments({
      userId: authResult.user.id,
      request: parsed.request,
    });
    if (!result.ok) {
      return jsonError(result.status, result.error);
    }
    return Response.json(result.response, { status: 200 });
  },
);

export const GET = v1Route(
  '[brandNamespace]/desktop-inventory/documents',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }
    if (!(await isRemoteControlEntitledForApiUser(authResult.user))) {
      return jsonError(403, `${REMOTE_CONTROL_LABEL} is disabled.`);
    }

    const clientDeviceId = readClientDeviceId(request);
    if (clientDeviceId === null) {
      return jsonError(400, 'clientDeviceId is required.');
    }
    return Response.json(
      await listDesktopInventoryManifest({
        userId: authResult.user.id,
        clientDeviceId,
      }),
      { headers: { 'cache-control': 'no-store' } },
    );
  },
);

export const DELETE = v1Route(
  '[brandNamespace]/desktop-inventory/documents',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const clientDeviceId = readClientDeviceId(request);
    if (clientDeviceId === null) {
      return jsonError(400, 'clientDeviceId is required.');
    }
    const response: DesktopInventoryDeleteResponse =
      await deleteDesktopInventoryDocuments({
        userId: authResult.user.id,
        clientDeviceId,
      });
    return Response.json(response, {
      status: 200,
      headers: { 'cache-control': 'no-store' },
    });
  },
);
