import {
  AGENT_TASK_TRANSCRIPT_PAGE_DEFAULT,
  AGENT_TASK_TRANSCRIPT_PAGE_MAX,
  CloudAgentTaskReadInputError,
  readAgentTaskTranscriptForChat,
  resolveAgentTaskReadTarget,
} from '@/lib/cloud/cloud-agent-task-reads';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { isAgentTaskId } from '@/lib/cloud/agent-task-reads-wire';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ chatId: string; taskId: string }>;
}

/**
 * One backward page of a task's transcript (REG-3089): Core's message rows
 * and durable events, ascending, with an opaque `before` for the next older
 * page (null at the start of the task).
 */
export const GET = cloudRoute(
  'chats/[chatId]/agent-tasks/[taskId]/transcript',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    const { chatId, taskId } = await context.params;
    if (!isAgentTaskId(taskId)) return jsonError(404, 'task not found');
    const search = new URL(request.url).searchParams;
    const before = search.get('before');
    const rawLimit = search.get('limit');
    const limit =
      rawLimit === null ? AGENT_TASK_TRANSCRIPT_PAGE_DEFAULT : Number(rawLimit);
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > AGENT_TASK_TRANSCRIPT_PAGE_MAX
    )
      return jsonError(400, 'invalid limit');

    const target = await resolveAgentTaskReadTarget(auth.user, chatId);
    if (target === null) return jsonError(404, 'chat not found');
    try {
      return Response.json(
        await readAgentTaskTranscriptForChat(target, taskId, {
          ...(before === null ? {} : { before }),
          limit,
        }),
      );
    } catch (error) {
      if (error instanceof CloudAgentTaskReadInputError)
        return jsonError(400, error.message);
      throw error;
    }
  },
);
