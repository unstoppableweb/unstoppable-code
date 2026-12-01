import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { resolveCloudChatAccess } from '@/lib/cloud/cloud-chat-access';
import {
  CloudConversationCursorError,
  loadOwnedConversation,
} from '@/lib/cloud/cloud-conversation-service';
import { loadConversationSnapshotBody } from '@/lib/cloud/cloud-conversation-snapshot-body';
import { conversationRouteError } from '@/lib/cloud/conversation-route-error';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

export const GET = cloudRoute(
  'chats/[chatId]/conversation',
  async (request: Request, context: RouteContext) => {
    // Past the cookie cache: a chat's recovery read after the server ended
    // the session is refused (CAN-7895).
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
      disableCookieCache: true,
    });
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    const access = await resolveCloudChatAccess(auth.user, chatId);
    if (!access?.actor.capabilities.includes('VIEW')) {
      return jsonError(404, 'chat not found');
    }

    const search = new URL(request.url).searchParams;
    const cursor = search.get('cursor') ?? undefined;
    if (cursor !== undefined && (cursor.length === 0 || cursor.length > 2048)) {
      return jsonError(400, 'invalid cursor');
    }
    const rawLimit = search.get('limit');
    const limit = rawLimit === null ? undefined : Number(rawLimit);
    if (
      limit !== undefined &&
      (!Number.isInteger(limit) || limit < 1 || limit > 100)
    ) {
      return jsonError(400, 'invalid limit');
    }

    try {
      if (cursor !== undefined) {
        return Response.json(
          await loadOwnedConversation(access.chat, {
            cursor,
            ...(limit === undefined ? {} : { limit }),
          }),
        );
      }
      // One assembly with the web core's revision 3 read (CAN-6863).
      const { body } = await loadConversationSnapshotBody(access, {
        ...(limit === undefined ? {} : { limit }),
      });
      return Response.json(body);
    } catch (error) {
      // A cursor naming a session outside this chat's chain (REG-3022 C3).
      if (error instanceof CloudConversationCursorError) {
        return jsonError(400, 'invalid cursor');
      }
      const response = conversationRouteError(error);
      if (response !== undefined) return response;
      throw error;
    }
  },
);
