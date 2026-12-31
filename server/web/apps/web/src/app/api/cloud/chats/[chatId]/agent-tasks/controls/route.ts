import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { resolveCloudChatAccess } from '@/lib/cloud/cloud-chat-access';
import { readChatAgentTaskControls } from '@/lib/cloud/cloud-agent-task-commands';
import { NO_AGENT_TASK_CONTROLS } from '@/lib/cloud/agent-task-stop-wire';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

export const GET = cloudRoute(
  'chats/[chatId]/agent-tasks/controls',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    const access = await resolveCloudChatAccess(auth.user, chatId);
    if (!access?.actor.capabilities.includes('VIEW')) {
      return jsonError(404, 'chat not found');
    }
    if (!access.actor.capabilities.includes('PROMPT')) {
      return Response.json(NO_AGENT_TASK_CONTROLS);
    }
    return Response.json(await readChatAgentTaskControls(access.chat));
  },
);
