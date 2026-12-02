import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  CloudContinuationReceiptConflictError,
  CloudTerminalSourceConflictError,
  continueCloudChat,
  forkCloudChat,
} from '@/lib/cloud/cloud-service';
import { cloudForkRouteErrorResponse } from '@/lib/cloud/cloud-fork-route-error';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { isUuid } from '@/lib/uuid';
import { CLOUD_FORK_CONFLICT_MESSAGES } from '@/lib/cloud/cloud-fork-conflicts';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

/** Continue in place or create an explicit branch fork of one owned chat. */
export const POST = cloudRoute(
  'chats/[chatId]/fork',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    const parsed = await readJsonObjectBody(request);
    if (!parsed.ok) return parsed.response;
    const mode = parsed.body.mode;
    if (mode !== 'continue' && mode !== 'branch') {
      return jsonError(400, 'invalid fork mode');
    }
    if (
      typeof parsed.body.sourceAgentSessionId !== 'string' ||
      parsed.body.sourceAgentSessionId.length === 0
    ) {
      return jsonError(400, 'sourceAgentSessionId is required');
    }
    if (
      mode === 'branch' &&
      (typeof parsed.body.externalId !== 'string' ||
        !isUuid(parsed.body.externalId))
    ) {
      return jsonError(400, 'valid externalId is required');
    }
    if (
      parsed.body.fastMode !== undefined &&
      typeof parsed.body.fastMode !== 'boolean'
    ) {
      return jsonError(400, 'invalid fastMode');
    }

    try {
      let chat;
      if (mode === 'continue') {
        const sourceAgentSessionId = parsed.body.sourceAgentSessionId;
        if (typeof sourceAgentSessionId !== 'string') {
          return jsonError(400, 'sourceAgentSessionId is required');
        }
        chat =
          typeof parsed.body.fastMode === 'boolean'
            ? await continueCloudChat(
                auth.user.id,
                chatId,
                sourceAgentSessionId,
                parsed.body.fastMode,
              )
            : await continueCloudChat(
                auth.user.id,
                chatId,
                sourceAgentSessionId,
              );
      } else {
        const externalId = parsed.body.externalId;
        const sourceAgentSessionId = parsed.body.sourceAgentSessionId;
        if (typeof externalId !== 'string') {
          return jsonError(400, 'valid externalId is required');
        }
        if (typeof sourceAgentSessionId !== 'string') {
          return jsonError(400, 'sourceAgentSessionId is required');
        }
        chat = await forkCloudChat(
          auth.user.id,
          chatId,
          sourceAgentSessionId,
          externalId,
        );
      }
      return Response.json({ chat }, { status: mode === 'branch' ? 201 : 200 });
    } catch (error) {
      const mapped = cloudForkRouteErrorResponse(error);
      if (mapped !== undefined) return mapped;
      // CAN-4002: a live pre-fix v1 continuation blocks this v2 chat; a
      // branch fork still carries its history forward.
      if (error instanceof CloudContinuationReceiptConflictError) {
        return Response.json(
          {
            error: {
              code: 'continuation_receipt_conflict',
              message:
                CLOUD_FORK_CONFLICT_MESSAGES.continuation_receipt_conflict,
            },
          },
          { status: 409 },
        );
      }
      if (
        error instanceof CloudTerminalSourceConflictError ||
        (mode === 'continue' &&
          error instanceof CoreApiError &&
          error.status === 409 &&
          // An older-format chat (CAN-6924) answers as cloudRoute does.
          error.code !== 'AGENT_CONVERSATION_PROTOCOL_MISMATCH')
      ) {
        return Response.json(
          {
            error: {
              code: 'terminal_chat_state_changed',
              message: CLOUD_FORK_CONFLICT_MESSAGES.terminal_chat_state_changed,
            },
          },
          { status: 409 },
        );
      }
      throw error;
    }
  },
);
