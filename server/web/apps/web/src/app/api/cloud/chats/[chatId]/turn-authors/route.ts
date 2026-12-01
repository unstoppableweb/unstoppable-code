import { resolveCloudChatAccess } from '@/lib/cloud/cloud-chat-access';
import { getCloudChatTurnAuthors } from '@/lib/cloud/cloud-chat-turn-authors';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { isUuid } from '@/lib/uuid';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

export const GET = cloudRoute(
  'chats/[chatId]/turn-authors',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    const access = await resolveCloudChatAccess(auth.user, chatId);
    if (!access?.actor.capabilities.includes('VIEW')) {
      return jsonError(404, 'chat not found');
    }

    const rawIds = new URL(request.url).searchParams.get('clientRequestId');
    const ids = rawIds?.split(',') ?? [];
    if (ids.length === 0 || ids.length > 100 || ids.some((id) => !isUuid(id))) {
      return jsonError(400, 'invalid clientRequestId');
    }
    const uniqueIds = [...new Set(ids)];
    return Response.json({
      authors: await getCloudChatTurnAuthors(chatId, uniqueIds),
    });
  },
);
