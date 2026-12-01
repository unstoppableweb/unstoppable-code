import { accountRoute } from '@/lib/observability/api-route';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';
import {
  ApiKeyServiceError,
  createUserApiKey,
  listUserApiKeys,
} from '@/lib/api-key-service';
import { resolveTrustedClientIp } from '@/lib/client-ip';

function extractApiKeyName(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || !('name' in body)) {
    return null;
  }

  return typeof body.name === 'string' ? body.name : null;
}

export const GET = accountRoute(
  'api-keys',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);

    if (!authResult.ok) {
      return authResult.response;
    }

    return Response.json(await listUserApiKeys(authResult.user));
  },
);

export const POST = accountRoute(
  'api-keys',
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

    const name = extractApiKeyName(body);

    if (name === null) {
      return jsonError(400, 'API key name is required');
    }

    try {
      const responseBody = await createUserApiKey(authResult.user, {
        name,
        source: 'MANUAL',
        createdIp: resolveTrustedClientIp(request),
      });
      return Response.json(responseBody, { status: 201 });
    } catch (error) {
      if (error instanceof ApiKeyServiceError) {
        return jsonError(error.status, error.message);
      }

      throw error;
    }
  },
);
