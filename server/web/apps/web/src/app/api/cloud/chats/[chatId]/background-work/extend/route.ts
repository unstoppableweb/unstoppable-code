import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import { resolveCloudChatAccess } from '@/lib/cloud/cloud-chat-access';
import { extendChatBackgroundWork } from '@/lib/cloud/cloud-background-work-commands';
import { BACKGROUND_WORK_NOT_EXTENDABLE } from '@/lib/cloud/background-work-wire';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

export const POST = cloudRoute(
  'chats/[chatId]/background-work/extend',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    const access = await resolveCloudChatAccess(auth.user, chatId);
    if (!access?.actor.capabilities.includes('PROMPT')) {
      return jsonError(404, 'chat not found');
    }
    try {
      const result = await extendChatBackgroundWork(access.chat);
      switch (result.kind) {
        case 'extended':
          return Response.json(result.backgroundWork);
        case 'not-found':
          return jsonError(404, 'chat not found');
        case 'not-extendable':
          return Response.json(
            {
              error: 'No background work is waiting to stop.',
              code: BACKGROUND_WORK_NOT_EXTENDABLE,
            },
            { status: 409 },
          );
      }
    } catch (error) {
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, 'chat not found');
      }
      throw error;
    }
  },
);
