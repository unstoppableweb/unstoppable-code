/**
 * Revokes one of the account's devices' relay tokens (CAN-7468). The desktop
 * calls it when it signs out (its own device) and when it forgets a
 * controller (that controller's device); the relay then closes the device's
 * open connections and refuses its earlier tokens.
 */
import { DeviceRelayRevokeRequestSchema } from '@canopy/protocol/device-relay';
import {
  getCurrentCanopyApiUser,
  isGuestPrincipal,
} from '@/lib/canopy-api-auth';
import { revokeDeviceRelayAccess } from '@/lib/device-relay/revocations';
import { v1Route } from '@/lib/observability/api-route';
import {
  RequestBodyTooLargeError,
  readBoundedRequestText,
} from '@/lib/read-bounded-request-text';

export const dynamic = 'force-dynamic';
const MAX_REQUEST_BYTES = 1024;

function errorResponse(status: number, error: string): Response {
  return Response.json(
    { error },
    { status, headers: { 'cache-control': 'no-store' } },
  );
}

export const POST = v1Route(
  'device-relay/revocations',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) return errorResponse(auth.status, auth.error);
    if (isGuestPrincipal(auth.user) || auth.user.isServiceAccount)
      return errorResponse(403, 'A personal account is required.');
    let body: unknown;
    try {
      body = JSON.parse(
        await readBoundedRequestText(request, MAX_REQUEST_BYTES),
      );
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError)
        return errorResponse(413, error.message);
      if (error instanceof SyntaxError)
        return errorResponse(400, 'Request body must be valid JSON.');
      throw error;
    }
    const parsed = DeviceRelayRevokeRequestSchema.safeParse(body);
    if (!parsed.success)
      return errorResponse(400, 'Invalid revocation request.');
    const result = await revokeDeviceRelayAccess(
      auth.user.id,
      auth.user.apiKeyId,
      parsed.data,
    );
    if (result === 'too_many')
      return errorResponse(
        429,
        'This account revoked relay access for too many devices in the last 24 hours.',
      );
    if (result === 'busy') return errorResponse(503, 'busy');
    return new Response(null, {
      status: 204,
      headers: { 'cache-control': 'no-store' },
    });
  },
);
