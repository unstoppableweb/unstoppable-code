import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import { resolveCloudChatAccess } from '@/lib/cloud/cloud-chat-access';
import { resumeChatWakes } from '@/lib/cloud/cloud-agent-task-commands';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

/**
 * Lets Core start wake turns again after it paused them for running too many
 * in a row or in a day (CAN-5279, security B8). Only the owner or a `PROMPT`
 * member may; Core resolves the session from the chat.
 */
export const POST = cloudRoute(
  'chats/[chatId]/wake/resume',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    const access = await resolveCloudChatAccess(auth.user, chatId);
    if (!access?.actor.capabilities.includes('PROMPT')) {
      return jsonError(404, 'chat not found');
    }
    try {
      const result = await resumeChatWakes(access.chat);
      return result.kind === 'resumed'
        ? Response.json({ wakeParked: null })
        : jsonError(404, 'chat not found');
    } catch (error) {
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, 'chat not found');
      }
      throw error;
    }
  },
);
