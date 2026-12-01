import { accountRoute } from '@/lib/observability/api-route';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';
import { ApiKeyServiceError, deleteUserApiKey } from '@/lib/api-key-service';

export const DELETE = accountRoute(
  'api-keys/[apiKeyId]',
  async (
    request: Request,
    { params }: { params: Promise<{ apiKeyId: string }> },
  ): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);

    if (!authResult.ok) {
      return authResult.response;
    }

    const { apiKeyId } = await params;

    try {
      await deleteUserApiKey(authResult.user, apiKeyId);
      return new Response(null, { status: 204 });
    } catch (error) {
      if (error instanceof ApiKeyServiceError) {
        return jsonError(error.status, error.message);
      }

      throw error;
    }
  },
);
