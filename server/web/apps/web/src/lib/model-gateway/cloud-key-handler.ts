import { z } from 'zod';
import { MODEL_GATEWAY_MAX_BASE_URL_LENGTH } from '@canopy/protocol/canopy-server';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody, teamErrorResponse } from '@/lib/teams/route-support';
import {
  readCloudGatewayKeyStatus,
  removeCloudGatewayKey,
  saveCloudGatewayKey,
  type CloudGatewayKeyStatus,
} from './cloud-key';
import { resolvePersonalGatewayScope } from './service';

const saveSchema = z.object({
  apiKey: z.string().trim().min(1).max(4096),
  expectedBaseUrl: z.string().max(MODEL_GATEWAY_MAX_BASE_URL_LENGTH).optional(),
  expectedGatewayId: z.uuid().optional(),
});

/** GET/PUT/DELETE the caller's cloud key. The key is never returned or logged. */
export async function handleCloudKey(
  request: Request,
  scope: 'personal' | { organizationId: string },
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  try {
    const organizationId =
      scope === 'personal'
        ? (await resolvePersonalGatewayScope(auth.user.id)).externalId
        : scope.organizationId;
    const headers = { 'cache-control': 'private, no-store' };
    let status: CloudGatewayKeyStatus;
    if (request.method === 'PUT') {
      const body = await parseJsonBody(request, { maxBytes: 8 * 1024 });
      if (!body.ok) return body.response;
      const input = saveSchema.safeParse(body.body);
      if (!input.success) return jsonError(400, 'Enter an API key.');
      status = await saveCloudGatewayKey(
        auth.user,
        organizationId,
        input.data.apiKey,
        input.data.expectedBaseUrl,
        input.data.expectedGatewayId,
      );
    } else if (request.method === 'DELETE') {
      status = await removeCloudGatewayKey(auth.user, organizationId);
    } else {
      const result = await readCloudGatewayKeyStatus(auth.user, organizationId);
      return Response.json(result, { headers });
    }
    return Response.json({ status }, { headers });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
