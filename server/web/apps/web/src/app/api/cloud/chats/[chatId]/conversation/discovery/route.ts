import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  findCloudChatContainer,
  resolveCloudChatAccess,
} from '@/lib/cloud/cloud-chat-access';
import { discoverOwnedConversation } from '@/lib/cloud/cloud-conversation-service';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

export const GET = cloudRoute(
  'chats/[chatId]/conversation/discovery',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    const access = await resolveCloudChatAccess(auth.user, chatId);
    if (!access?.actor.capabilities.includes('VIEW')) {
      return jsonError(404, 'chat not found');
    }
    const [discovery, container] = await Promise.all([
      discoverOwnedConversation(access.chat),
      findCloudChatContainer(chatId),
    ]);
    return Response.json({
      ...discovery,
      actor: {
        isOwner: access.actor.isOwner,
        capabilities: access.actor.capabilities,
      },
      sharedSince: container?.createdAt.toISOString() ?? null,
    });
  },
);
