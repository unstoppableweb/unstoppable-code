import { readTurnBoundSessionId } from '@/lib/cloud/cloud-worktree-chat-continuation';
import { after } from 'next/server';
import { resolveCloudChatAccess } from '@/lib/cloud/cloud-chat-access';
import { CloudChatActorInputError } from '@/lib/cloud/cloud-chat-actor';
import { sendCloudConversationTurnForActor } from '@/lib/cloud/cloud-conversation-turn-for-actor';
import {
  chatContinuationRouteError,
  conversationRouteError,
} from '@/lib/cloud/conversation-route-error';
import {
  cloudLatencyContext,
  measureCloudLatency,
  recordCloudLatency,
} from '@/lib/cloud/cloud-latency';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
import { isCoreThinkingLevel } from '@/lib/cloud/thinking';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { resolveCloudRequestClient } from '@/lib/product-activity/client-surface';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

export const POST = cloudRoute(
  'chats/[chatId]/conversation/turns',
  async (request: Request, context: RouteContext) => {
    return cloudLatencyContext(request, async () => {
      const auth = await measureCloudLatency('auth', {}, () =>
        getCurrentSessionUser(request, { allowAnonymous: true }),
      );
      if (!auth.ok) return auth.response;

      const { chatId } = await context.params;
      const access = await measureCloudLatency('ownership', { chatId }, () =>
        resolveCloudChatAccess(auth.user, chatId),
      );
      if (!access?.actor.capabilities.includes('PROMPT')) {
        return jsonError(404, 'chat not found');
      }

      const parsed = await readJsonObjectBody(request);
      if (!parsed.ok) return parsed.response;
      const body = parsed.body;
      if (typeof body.clientRequestId !== 'string') {
        return jsonError(400, 'invalid clientRequestId');
      }
      if (
        body.modelDefinitionId !== undefined &&
        (typeof body.modelDefinitionId !== 'string' ||
          body.modelDefinitionId.length === 0)
      ) {
        return jsonError(400, 'invalid modelDefinitionId');
      }
      if (
        body.thinkingEffort !== undefined &&
        body.thinkingEffort !== null &&
        !isCoreThinkingLevel(body.thinkingEffort)
      ) {
        return jsonError(400, 'invalid thinkingEffort');
      }
      if (body.fastMode !== undefined && typeof body.fastMode !== 'boolean') {
        return jsonError(400, 'invalid fastMode');
      }
      if (
        body.retryUncertain !== undefined &&
        typeof body.retryUncertain !== 'boolean'
      ) {
        return jsonError(400, 'invalid retryUncertain');
      }
      if (
        body.cloudAttachments !== undefined &&
        !Array.isArray(body.cloudAttachments)
      ) {
        return jsonError(400, 'invalid cloudAttachments');
      }
      if (
        body.fileReferences !== undefined &&
        !Array.isArray(body.fileReferences)
      ) {
        return jsonError(400, 'invalid fileReferences');
      }

      const boundSessionId = readTurnBoundSessionId(request.headers);
      if (boundSessionId === null)
        return jsonError(400, 'invalid bound session id');
      try {
        const result = await sendCloudConversationTurnForActor(
          {
            kind: 'session',
            personAuthenticated: true,
            user: auth.user,
            request,
            client: resolveCloudRequestClient(request.headers),
          },
          {
            access,
            ...(boundSessionId === undefined ? {} : { boundSessionId }),
            clientRequestId: body.clientRequestId,
            content: body.content,
            ...(typeof body.retryUncertain === 'boolean'
              ? { retryUncertain: body.retryUncertain }
              : {}),
            ...(typeof body.modelDefinitionId === 'string'
              ? { modelDefinitionId: body.modelDefinitionId }
              : {}),
            ...(body.thinkingEffort === null ||
            isCoreThinkingLevel(body.thinkingEffort)
              ? { thinkingEffort: body.thinkingEffort }
              : {}),
            ...(typeof body.fastMode === 'boolean'
              ? { fastMode: body.fastMode }
              : {}),
            ...(Array.isArray(body.cloudAttachments)
              ? { cloudAttachments: body.cloudAttachments }
              : {}),
            ...(Array.isArray(body.fileReferences)
              ? { fileReferences: body.fileReferences }
              : {}),
          },
          { after },
        );
        recordCloudLatency('response_ready', {
          chatId,
          // A worktree rebuild may have moved the chat (REG-3022 C3).
          agentSessionId: result.sessionId,
          acceptedMessageId: result.message.id,
        });
        return Response.json(result, { status: 201 });
      } catch (error) {
        if (error instanceof CloudChatActorInputError) {
          return jsonError(error.status, error.message);
        }
        const response =
          chatContinuationRouteError(error) ?? conversationRouteError(error);
        if (response !== undefined) {
          return response;
        }
        throw error;
      }
    });
  },
);
