import { accountRoute } from '@/lib/observability/api-route';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';
import { sendPushToUser } from '@/lib/push/push-service';

export const POST = accountRoute(
  'devices/test',
  async (request: Request): Promise<Response> => {
    if (process.env.NODE_ENV === 'production') {
      return jsonError(404, 'Not found');
    }

    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }

    const result = await sendPushToUser(authResult.user.id, {
      title: 'Test notification',
      body: 'Push notifications are working.',
      data: { type: 'test' },
    });
    return Response.json(result);
  },
);
