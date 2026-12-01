import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  CloudNotFoundError,
  interruptChatTurn,
} from '@/lib/cloud/cloud-service';
import { resolveCloudChatAccess } from '@/lib/cloud/cloud-chat-access';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string; turnId: string }>;
}

export const POST = cloudRoute(
  'chats/[chatId]/turns/[turnId]/interrupt',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    const { chatId, turnId } = await context.params;
    if (turnId.trim().length === 0 || turnId.length > 512) {
      return jsonError(400, 'invalid turnId');
    }
    const access = await resolveCloudChatAccess(auth.user, chatId);
    if (!access?.actor.capabilities.includes('PROMPT')) {
      return jsonError(404, 'chat not found');
    }

    try {
      return Response.json(await interruptChatTurn(access.chat, turnId));
    } catch (error) {
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, 'chat not found');
      }
      throw error;
    }
  },
);
