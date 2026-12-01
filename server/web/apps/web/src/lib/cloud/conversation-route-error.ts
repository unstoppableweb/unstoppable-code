import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { CloudCapabilityReconcileError } from '@/lib/capabilities/capability-reconcile-error';
import {
  CloudBillingError,
  cloudBillingErrorBody,
} from '@/lib/cloud/cloud-billing';
import { CloudChatAttachmentError } from '@/lib/cloud/cloud-chat-attachments';
import { CloudChatFileReferenceError } from '@/lib/cloud/cloud-chat-file-references';
import {
  CloudLifecycleConflictError,
  CloudNotFoundError,
} from '@/lib/cloud/cloud-errors';
import {
  CloudCapabilityDeliveryBusyError,
  CloudInvalidModelError,
} from '@/lib/cloud/cloud-service';
import { GuestModelUnavailableError } from '@/lib/cloud/guest-model-error';
import { maybeParseConversationCoreError } from './conversation-v2-wire';
import { ModelPolicyDeniedError } from '@/lib/model-policy/model-policy-service';
import { CloudAutoModelReplayUnavailableError } from '@/lib/cloud/auto-model-routing';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';
import {
  ModelRoutingDigestConflictError,
  ModelRoutingInProgressError,
} from '@/lib/model-routing/model-routing-service';
import { INSTRUMENTED_ERROR_CODE_HEADER } from '@/lib/observability/instrumented-route';
import {
  ChatSendSupersededError,
  ChatSendSupersedePendingError,
  isCoreCommandFencedError,
} from '@/lib/cloud/cloud-chat-command-fence';

export const SHARED_CHAT_OWNER_SETTINGS_ERROR =
  'shared chat turns cannot override owner settings';

/**
 * A rebuilt worktree's chat continuation (REG-3022 C3) that lost a race
 * before a turn: the worktree moved under its rehome, or the chat was
 * archived or purged. Answered as the chat and fork routes answer them.
 */
export function chatContinuationRouteError(
  error: unknown,
): Response | undefined {
  if (error instanceof CloudLifecycleConflictError) {
    return Response.json({ error: error.message }, { status: 409 });
  }
  if (error instanceof CloudNotFoundError) {
    return Response.json({ error: 'chat not found' }, { status: 404 });
  }
  return undefined;
}

export function conversationRouteError(error: unknown): Response | undefined {
  if (error instanceof CloudBillingError) {
    return Response.json(
      { error: cloudBillingErrorBody(error) },
      {
        status: 402,
        headers: { [INSTRUMENTED_ERROR_CODE_HEADER]: error.code },
      },
    );
  }
  if (
    error instanceof CloudChatAttachmentError ||
    error instanceof CloudChatFileReferenceError
  ) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof CloudInvalidModelError) {
    return Response.json({ error: error.message }, { status: 400 });
  }
  if (error instanceof CloudCapabilityDeliveryBusyError) {
    return Response.json(
      { error: { code: error.code, message: error.message } },
      {
        status: 409,
        headers: {
          'Retry-After': String(error.retryAfterSeconds),
          [INSTRUMENTED_ERROR_CODE_HEADER]: error.code,
        },
      },
    );
  }
  if (error instanceof CloudCapabilityReconcileError) {
    return Response.json(
      { error: { code: error.code, message: error.message } },
      {
        status: 503,
        headers: {
          'Retry-After': String(error.retryAfterSeconds),
          [INSTRUMENTED_ERROR_CODE_HEADER]: error.code,
        },
      },
    );
  }
  if (error instanceof ModelRoutingDigestConflictError) {
    return Response.json({ error: error.message }, { status: 409 });
  }
  if (error instanceof CloudAutoModelReplayUnavailableError) {
    return Response.json(
      { error: { code: error.code, message: error.message } },
      { status: 409 },
    );
  }
  if (error instanceof WorkOwnerRefusedError) {
    return Response.json(
      { error: { code: error.code, message: error.message } },
      {
        status: error.status,
        headers: { [INSTRUMENTED_ERROR_CODE_HEADER]: error.code },
      },
    );
  }
  if (error instanceof ModelRoutingInProgressError) {
    return Response.json(
      { error: { code: error.code, message: error.message } },
      {
        status: 409,
        headers: { 'Retry-After': String(error.retryAfterSeconds) },
      },
    );
  }
  // No guest-allowed model is resolvable right now (CAN-3026). Transient
  // server-side gap, not a bad request — and never a silent fallback onto the
  // persona default.
  if (error instanceof GuestModelUnavailableError) {
    return Response.json({ error: error.message }, { status: 503 });
  }
  if (error instanceof ModelPolicyDeniedError) {
    return Response.json(
      { error: { code: error.code, message: error.message } },
      {
        status: 403,
        headers: { [INSTRUMENTED_ERROR_CODE_HEADER]: error.code },
      },
    );
  }
  // Being superseded (CAN-6856): retry with the same request id, since the
  // supersede may yet find this send applied. Core's fenced refusal that the
  // send fence didn't resolve reads the same: never a definitive refusal.
  if (
    error instanceof ChatSendSupersedePendingError ||
    isCoreCommandFencedError(error)
  ) {
    return Response.json(
      {
        error: {
          code: 'message_supersede_pending',
          message:
            'This message is being checked against a later send. Try again in a moment.',
        },
      },
      {
        // 503, not 409: a shipped browser retries any 5xx, but reads a 409
        // it doesn't list as a refusal and takes the message back.
        status: 503,
        headers: {
          'Retry-After': '1',
          [INSTRUMENTED_ERROR_CODE_HEADER]: 'message_supersede_pending',
        },
      },
    );
  }
  // The chat's user superseded this send (CAN-6856): it was not sent.
  if (error instanceof ChatSendSupersededError) {
    return Response.json(
      {
        error: {
          code: 'message_superseded',
          message:
            'This message was replaced by a later send and was not sent.',
        },
      },
      {
        status: 409,
        headers: { [INSTRUMENTED_ERROR_CODE_HEADER]: 'message_superseded' },
      },
    );
  }
  if (
    error instanceof CoreApiError &&
    error.status === 409 &&
    error.code === 'AGENT_SESSION_ALREADY_TERMINAL'
  ) {
    return Response.json(
      {
        error: {
          code: 'terminal_chat_state_changed',
          message:
            'This chat ended. Continue it or fork it before sending another message.',
        },
      },
      { status: 409 },
    );
  }
  if (
    error instanceof CoreApiError &&
    maybeParseConversationCoreError(error.body) !== undefined
  ) {
    return Response.json(error.body, { status: error.status });
  }
  return undefined;
}
