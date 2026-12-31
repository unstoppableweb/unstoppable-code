import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  CloudNotFoundError,
  cancelChatTurn,
  getOwnedChat,
} from '@/lib/cloud/cloud-service';
import { withdrawCloudWorktreeFirstMessageForChat } from '@/lib/cloud/cloud-worktrees';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

export const POST = cloudRoute(
  'chats/[chatId]/cancel',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    const body: unknown = await request.json().catch(() => null);
    const withdrawingFirstMessage =
      typeof body === 'object' &&
      body !== null &&
      Reflect.get(body, 'withdrawFirstMessage') === true;
    const dismissingFirstMessage =
      withdrawingFirstMessage &&
      Reflect.get(body, 'firstMessageWithdrawalMode') === 'dismiss';
    if (withdrawingFirstMessage) {
      const withdrawn = await withdrawCloudWorktreeFirstMessageForChat(
        auth.user.id,
        chatId,
        dismissingFirstMessage ? 'dismiss' : 'stop',
      );
      if (withdrawn !== null) {
        return Response.json({ withdrawn: true, ...withdrawn });
      }
    }
    const chat = await getOwnedChat(auth.user.id, chatId);
    if (!chat) return jsonError(404, 'chat not found');

    try {
      const result = await cancelChatTurn(chat);
      if (withdrawingFirstMessage) {
        const withdrawn = await withdrawCloudWorktreeFirstMessageForChat(
          auth.user.id,
          chatId,
          'cancelled',
        );
        if (withdrawn !== null) {
          const settled = dismissingFirstMessage
            ? await withdrawCloudWorktreeFirstMessageForChat(
                auth.user.id,
                chatId,
                'dismiss',
              )
            : withdrawn;
          return Response.json({ withdrawn: true, ...(settled ?? withdrawn) });
        }
      }
      return Response.json(result);
    } catch (error) {
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, 'chat not found');
      }
      throw error;
    }
  },
);
