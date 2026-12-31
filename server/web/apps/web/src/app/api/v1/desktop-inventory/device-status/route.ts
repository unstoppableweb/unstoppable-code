import {
  MAX_DESKTOP_INVENTORY_DEVICE_STATUS_REQUEST_BYTES,
  parseDesktopInventoryDeviceStatusRequest,
  type DesktopInventoryDeviceStatusResponse,
} from '@canopy/protocol/desktop-inventory';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRequest } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/remote-control/api';
import {
  RequestBodyTooLargeError,
  readBoundedRequestText,
} from '@/lib/read-bounded-request-text';
import { recordDesktopInventoryDeviceStatus } from '@/lib/desktop-inventory/desktop-inventory-service';

export const PUT = v1Route(
  'desktop-inventory/device-status',
  async (request: Request): Promise<Response> => {
    const brand = await requireBrandForRequest(request);
    if (brand instanceof Response) return brand;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    let bodyText: string;
    try {
      bodyText = await readBoundedRequestText(
        request,
        MAX_DESKTOP_INVENTORY_DEVICE_STATUS_REQUEST_BYTES,
      );
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        return jsonError(413, 'Device status payload is too large.');
      }
      throw error;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      return jsonError(400, 'Request body must be valid JSON.');
    }
    const parsed = parseDesktopInventoryDeviceStatusRequest(body);
    if (!parsed.ok) {
      return jsonError(400, parsed.error);
    }

    const response: DesktopInventoryDeviceStatusResponse =
      await recordDesktopInventoryDeviceStatus({
        userId: authResult.user.id,
        request: parsed.request,
      });
    return Response.json(response, {
      status: 200,
      headers: { 'cache-control': 'no-store' },
    });
  },
);
