import { accountAppearanceSchema } from '@canopy/protocol/chat-detail';
import { accountRoute } from '@/lib/observability/api-route';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';
import {
  getAccountAppearance,
  updateAccountChatDetail,
} from '@/lib/account/appearance-service';

export const dynamic = 'force-dynamic';

// Account → Appearance: the account's chat detail level, which web chats read
// when they load.

export const GET = accountRoute(
  'appearance',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    return Response.json(await getAccountAppearance(authResult.user));
  },
);

export const PUT = accountRoute(
  'appearance',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }

    let body: unknown;
    try {
      body = JSON.parse(await request.text());
    } catch {
      return jsonError(400, 'Request body must be valid JSON');
    }
    const input = accountAppearanceSchema.safeParse(body);
    if (!input.success) {
      return jsonError(400, 'Send chatDetail as detailed, recent or compact');
    }

    return Response.json(
      await updateAccountChatDetail(authResult.user, input.data.chatDetail),
    );
  },
);
