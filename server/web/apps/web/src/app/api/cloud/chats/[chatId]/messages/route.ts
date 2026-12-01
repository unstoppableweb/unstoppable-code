import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  getOwnedChat,
  loadChatBootstrap,
  loadChatStatus,
} from '@/lib/cloud/cloud-service';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

export const GET = cloudRoute(
  'chats/[chatId]/messages',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    const chat = await getOwnedChat(auth.user.id, chatId);
    if (!chat) return jsonError(404, 'chat not found');
    const rawLimit = new URL(request.url).searchParams.get('limit');
    const limit = rawLimit === null ? 50 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1)
      return jsonError(400, 'invalid message limit');
    return Response.json(
      new URL(request.url).searchParams.get('statusOnly') === 'true'
        ? await loadChatStatus(chat)
        : rawLimit === null
          ? await loadChatBootstrap(chat)
          : await loadChatBootstrap(chat, limit),
    );
  },
);
