import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import { resolveCloudChatAccess } from '@/lib/cloud/cloud-chat-access';
import { stopChatAgentTask } from '@/lib/cloud/cloud-agent-task-commands';
import { AGENT_TASK_NOT_STOPPABLE } from '@/lib/cloud/agent-task-stop-wire';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string; taskId: string }>;
}

/**
 * Stops one agent task of a cloud chat (CAN-5205). Viewers of a shared chat
 * cannot stop its work: only the owner or a `PROMPT` member may.
 */
export const POST = cloudRoute(
  'chats/[chatId]/agent-tasks/[taskId]/stop',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    const { chatId, taskId } = await context.params;
    if (taskId.trim().length === 0 || taskId.length > 512) {
      return jsonError(400, 'invalid taskId');
    }
    const access = await resolveCloudChatAccess(auth.user, chatId);
    if (!access?.actor.capabilities.includes('PROMPT')) {
      return jsonError(404, 'chat not found');
    }
    try {
      const result = await stopChatAgentTask(access.chat, taskId);
      switch (result.kind) {
        case 'outcome':
          return Response.json({ outcome: result.outcome });
        case 'not-found':
          return jsonError(404, 'task not found');
        case 'not-stoppable':
          return Response.json(
            {
              error: "This task can't be stopped.",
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
