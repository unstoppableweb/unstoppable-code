import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import { resolveCloudChatAccess } from '@/lib/cloud/cloud-chat-access';
import { listCloudChatInteractions } from '@/lib/cloud/cloud-chat-interactions';
import type { CloudChatInteractionList } from '@/lib/cloud/agent-interaction-wire';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

/**
 * The questions and tool approvals the chat's agent is waiting on
 * (CAN-4162). Anyone who can see the chat sees them. Whoever may send in the
 * chat may answer questions, a guest owner included; only a signed-in owner
 * or `PROMPT` member may decide approvals.
 */
export const GET = cloudRoute(
  'chats/[chatId]/interactions',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    const access = await resolveCloudChatAccess(auth.user, chatId);
    if (!access) return jsonError(404, 'chat not found');
    try {
      const canPrompt = access.actor.capabilities.includes('PROMPT');
      const body: CloudChatInteractionList = {
        interactions: await listCloudChatInteractions(access.chat),
        canAnswerQuestions: canPrompt,
        canApprove: canPrompt && !auth.user.isAnonymous,
      };
      return Response.json(body);
    } catch (error) {
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, 'chat not found');
      }
      throw error;
    }
  },
);
