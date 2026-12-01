import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import { resolveCloudChatAccess } from '@/lib/cloud/cloud-chat-access';
import { stopAllChatAgentTasks } from '@/lib/cloud/cloud-agent-task-commands';
import { AGENT_TASK_NOT_STOPPABLE } from '@/lib/cloud/agent-task-stop-wire';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

/**
 * Stops every live background task of a cloud chat's session (CAN-5205,
 * security B6). Core picks the tasks from its own registry; the request
 * names none. Only the owner or a `PROMPT` member may.
 */
export const POST = cloudRoute(
  'chats/[chatId]/agent-tasks/stop-all',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    const access = await resolveCloudChatAccess(auth.user, chatId);
    if (!access?.actor.capabilities.includes('PROMPT')) {
      return jsonError(404, 'chat not found');
    }
    try {
      const result = await stopAllChatAgentTasks(access.chat);
      switch (result.kind) {
        case 'receipt':
          return Response.json({
            stopped: result.stopped,
            sessionEnded: result.sessionEnded,
          });
        case 'not-found':
          return jsonError(404, 'chat not found');
        case 'not-stoppable':
          return Response.json(
            {
              error: "This work can't be stopped.",
              code: AGENT_TASK_NOT_STOPPABLE,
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
