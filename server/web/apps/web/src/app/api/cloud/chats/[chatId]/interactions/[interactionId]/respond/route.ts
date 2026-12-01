import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { resolveCloudChatAccess } from '@/lib/cloud/cloud-chat-access';
import { respondToCloudChatInteraction } from '@/lib/cloud/cloud-chat-interactions';
import {
  INTERACTION_ALREADY_RESOLVED,
  cloudInteractionAnswerSchema,
} from '@/lib/cloud/agent-interaction-wire';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string; interactionId: string }>;
}

/**
 * Answers one question or tool approval the chat's agent waits on
 * (CAN-4162). Questions follow the send rule (the owner, a guest owner
 * included, or a `PROMPT` member); approvals need a signed-in owner or
 * `PROMPT` member, so the anonymous opt-in covers questions only. Anyone else
 * gets 404. The first answer wins: a later or repeated one gets 409
 * `INTERACTION_ALREADY_RESOLVED`, and the tool never runs without an approval.
 */
export const POST = cloudRoute(
  'chats/[chatId]/interactions/[interactionId]/respond',
  async (request: Request, context: RouteContext) => {
    const { chatId, interactionId } = await context.params;
    if (interactionId.trim().length === 0 || interactionId.length > 512) {
      return jsonError(400, 'invalid interactionId');
    }
    const answer = cloudInteractionAnswerSchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!answer.success) return jsonError(400, 'invalid answer');
    const auth =
      answer.data.kind === 'approval'
        ? await getCurrentSessionUser(request)
        : await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    const access = await resolveCloudChatAccess(auth.user, chatId);
    if (!access?.actor.capabilities.includes('PROMPT')) {
      return jsonError(404, 'chat not found');
    }
    const result = await respondToCloudChatInteraction(
      access.chat,
      interactionId,
      answer.data,
      auth.user.id,
    );
    switch (result.kind) {
      case 'answered':
        return Response.json({ answered: true });
      case 'not-found':
        return jsonError(404, 'interaction not found');
      case 'already-resolved':
        return Response.json(
          {
            error: 'This was already answered or has ended.',
            code: INTERACTION_ALREADY_RESOLVED,
          },
          { status: 409 },
        );
      case 'invalid':
        return jsonError(400, result.message);
    }
  },
);
