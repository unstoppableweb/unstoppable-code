import { accountRoute } from '@/lib/observability/api-route';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';
import {
  DeviceServiceError,
  registerUserDevice,
  unregisterUserDevice,
  type RegisterDeviceInput,
  type UnregisterDeviceInput,
} from '@/lib/account/device-service';

const DEVICE_PLATFORMS = ['IOS', 'ANDROID'] as const;

function parseRegisterDeviceRequest(
  value: unknown,
): RegisterDeviceInput | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  if (
    !('token' in value) ||
    typeof value.token !== 'string' ||
    value.token.length === 0
  ) {
    return null;
  }
  if (
    !('platform' in value) ||
    typeof value.platform !== 'string' ||
    !DEVICE_PLATFORMS.some((platform) => platform === value.platform)
  ) {
    return null;
  }
  const platform = DEVICE_PLATFORMS.find((p) => p === value.platform);
  if (platform === undefined) {
    return null;
  }
  return { token: value.token, platform };
}

function parseUnregisterDeviceRequest(
  value: unknown,
): UnregisterDeviceInput | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  if (
    !('token' in value) ||
    typeof value.token !== 'string' ||
    value.token.length === 0
  ) {
    return null;
  }
  return { token: value.token };
}

export const POST = accountRoute(
  'devices',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonError(400, 'Request body must be valid JSON');
    }

    const parsed = parseRegisterDeviceRequest(body);
    if (parsed === null) {
      return jsonError(400, 'A device token and platform are required');
    }

    try {
      const result = await registerUserDevice(authResult.user, parsed);
      return Response.json(result, { status: 201 });
    } catch (error) {
      if (error instanceof DeviceServiceError) {
        return jsonError(error.status, error.message);
      }
      throw error;
    }
  },
);

export const DELETE = accountRoute(
  'devices',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonError(400, 'Request body must be valid JSON');
    }

    const parsed = parseUnregisterDeviceRequest(body);
    if (parsed === null) {
      return jsonError(400, 'A device token is required');
    }

    try {
      await unregisterUserDevice(authResult.user, parsed);
      return new Response(null, { status: 204 });
    } catch (error) {
      if (error instanceof DeviceServiceError) {
        return jsonError(error.status, error.message);
      }
      throw error;
    }
  },
);
