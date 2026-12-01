import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { getOwnedChat } from '@/lib/cloud/cloud-service';
import { commandOwnedConversationTurn } from '@/lib/cloud/cloud-conversation-service';
import { conversationRouteError } from '@/lib/cloud/conversation-route-error';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
import { queuedEditHoldBindingError } from '@/lib/cloud/queued-edit-hold-binding';
import { isUuid } from '@/lib/uuid';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Operation = 'edit' | 'cancel' | 'promote';

interface RouteContext {
  params: Promise<{ chatId: string; turnId: string; operation: string }>;
}

function isOperation(value: string): value is Operation {
  return value === 'edit' || value === 'cancel' || value === 'promote';
}

export const POST = cloudRoute(
  'chats/[chatId]/conversation/turns/[turnId]/[operation]',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    const { chatId, turnId, operation } = await context.params;
    if (!isUuid(turnId) || !isOperation(operation)) {
      return jsonError(400, 'invalid conversation command');
    }
    const chat = await getOwnedChat(auth.user.id, chatId);
    if (!chat) return jsonError(404, 'chat not found');

    const parsed = await readJsonObjectBody(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    if (
      typeof body.commandId !== 'string' ||
      body.commandId.length === 0 ||
      body.commandId.length > 256 ||
      typeof body.expectedStateVersion !== 'string' ||
      !/^\d+$/.test(body.expectedStateVersion) ||
      (operation === 'edit' && body.content === undefined) ||
      (body.holdId !== undefined &&
        (operation !== 'edit' ||
          typeof body.holdId !== 'string' ||
          !isUuid(body.holdId))) ||
      (body.interruptTurnId !== undefined &&
        (operation !== 'promote' ||
          typeof body.interruptTurnId !== 'string' ||
          !body.interruptTurnId.trim() ||
          body.interruptTurnId.length > 256)) ||
      (body.runOnKeptSettings !== undefined &&
        (operation !== 'promote' ||
          typeof body.runOnKeptSettings !== 'boolean'))
    ) {
      return jsonError(400, 'invalid conversation command');
    }
    if (
      body.holdId !== undefined ||
      body.interruptTurnId !== undefined ||
      (operation === 'edit' && request.headers.has('x-cloud-bound-session-id'))
    ) {
      const bindingError = queuedEditHoldBindingError(request, chat);
      if (bindingError) return bindingError;
    }
    const input = {
      commandId: body.commandId,
      expectedStateVersion: body.expectedStateVersion,
      ...(operation === 'edit' ? { content: body.content } : {}),
      ...(typeof body.holdId === 'string' ? { holdId: body.holdId } : {}),
      ...(typeof body.interruptTurnId === 'string'
        ? { interruptTurnId: body.interruptTurnId }
        : {}),
      ...(typeof body.runOnKeptSettings === 'boolean'
        ? { runOnKeptSettings: body.runOnKeptSettings }
        : {}),
    };
    try {
      return Response.json(
        await commandOwnedConversationTurn(chat, turnId, operation, input),
      );
    } catch (error) {
      const response = conversationRouteError(error);
      if (response !== undefined) return response;
      throw error;
    }
  },
);
