import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { getOwnedChat } from '@/lib/cloud/cloud-service';
import { holdOwnedConversationTurn } from '@/lib/cloud/cloud-conversation-service';
import { conversationRouteError } from '@/lib/cloud/conversation-route-error';
import { queuedEditHoldBindingError } from '@/lib/cloud/queued-edit-hold-binding';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
import { isUuid } from '@/lib/uuid';
import type { QueuedTurnEditHoldInput } from '@/lib/cloud/conversation-v2-wire';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string; turnId: string; operation: string }>;
}

export const POST = cloudRoute(
  'chats/[chatId]/conversation/turns/[turnId]/hold/[operation]',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    const { chatId, turnId, operation } = await context.params;
    if (!isUuid(turnId) || !['acquire', 'renew', 'release'].includes(operation))
      return jsonError(400, 'invalid hold operation');
    const chat = await getOwnedChat(auth.user.id, chatId);
    if (!chat) return jsonError(404, 'chat not found');
    const bindingError = queuedEditHoldBindingError(request, chat);
    if (bindingError) return bindingError;
    const parsed = await readJsonObjectBody(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const input: QueuedTurnEditHoldInput | undefined =
      operation === 'acquire' &&
      typeof body.clientKey === 'string' &&
      body.clientKey.trim().length > 0 &&
      body.clientKey.length <= 256
        ? { operation: 'acquire' as const, clientKey: body.clientKey }
        : (operation === 'renew' || operation === 'release') &&
            typeof body.holdId === 'string' &&
            isUuid(body.holdId)
          ? { operation, holdId: body.holdId }
          : undefined;
    if (!input) return jsonError(400, 'invalid hold request');
    try {
      return Response.json(
        await holdOwnedConversationTurn(chat, turnId, input),
      );
    } catch (error) {
      const response = conversationRouteError(error);
      if (response) return response;
      throw error;
    }
  },
);
