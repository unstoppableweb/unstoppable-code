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

/**
 * Legacy whole-session cancellation for callers that still own that contract.
 * Browser cloud Stop/Force use the exact-turn interrupt route instead.
 *
 * Core's refusal is deliberately NOT swallowed: `cloudRoute` maps the facade's
 * `CoreApiError` onto its own status, so a session Core could not take terminal
 * (409 AGENT_SESSION_BUSY) reaches the client as a failed command. Reporting
 * success there would tell the user the turn stopped while it keeps running and
 * keeps spending credits.
 *
 * An explicit withdrawal (`{ withdrawFirstMessage: true }`) of the New Task
 * message the server still holds for a worktree's reserved first chat
 * (REG-3094), whether or not the chat exists yet, answers by taking that
 * message back: `{ withdrawn: true, text, worktree }`. Once the message is
 * posting, posted or may have reached Core before a timeout, and for every
 * other cancel, the session is cancelled before success is acknowledged.
 */
export const POST = cloudRoute(
  'chats/[chatId]/cancel',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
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
      // An unsettled row carrying the `''` session sentinel is indistinguishable
      // from a chat that does not exist, as far as this endpoint is concerned.
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, 'chat not found');
      }
      throw error;
    }
  },
);
