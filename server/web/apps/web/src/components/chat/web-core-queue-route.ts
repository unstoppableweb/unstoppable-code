import { secretRequestCapabilityHeaders } from '@/lib/cloud-client/agent-secret-requests';
import { CLOUD_TURN_DELIVERY_ATTEMPT_HEADER } from '@/lib/backend-api/request-headers';
import {
  CORE_CHAT_MESSAGE_SEND_SCHEMA_REVISION,
  CORE_CHAT_MESSAGE_SEND_THINKING_RESET_REVISION,
  CORE_CHAT_QUEUE_ENTRY_FORCE_SEND_NOW_REVISION,
  CORE_INSTRUCTION_DEFINITIONS,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import {
  ConversationCommandRecoveredError,
  type ConversationQueueRoute,
} from '@/lib/cloud-client/session-v2/store';
import { QUEUED_EDIT_HOLD_REJECTIONS } from '@/lib/cloud/queued-edit-hold-rejections';
import { isQueueRetryExpired } from '@/lib/cloud/queue-retry-expired';
import { isQueueEditHoldEnded } from '@/lib/cloud/queue-edit-hold-ended';
import { GENERIC_FAILURE_MESSAGE } from './cloud-request-error';
import {
  createKeyedWriteHistory,
  isUnknownKeyedWriteOutcome,
} from '@canopy/app-state/core-cowork';
import { ConversationTransportError } from '@/lib/cloud-client/transport/conversation-v2-transport-contract';
import {
  parseConversationSendReceipt,
  type ConversationCoreError,
} from '@/lib/cloud/conversation-v2-wire';
import {
  webCoreConnectSettled,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import {
  noteWebCoreCloudChatAutoRouting,
  refreshWebCoreCloudChatQueue,
} from '@/lib/web-core-client/cloud-chat-threads';
import { STATUS_BY_KIND, type WebCoreChatTarget } from './web-core-requests';

export interface WebCoreQueueTarget extends WebCoreChatTarget {
  readonly connection: WebCoreConnection;
  readonly recipient?: true;
}

const METHOD = {
  cancel: 'core.chat.queue.entry.cancel',
  promote: 'core.chat.queue.entry.force',
  edit: 'core.chat.queue.entry.update',
} as const;

const CommandReceipt =
  CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.cancel'].result;
const LockReceipt =
  CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.update'].result;
const SendParams =
  CORE_INSTRUCTION_DEFINITIONS['core.chat.message.send'].params;
const SendReceipt =
  CORE_INSTRUCTION_DEFINITIONS['core.chat.message.send'].result;

type HoldCode =
  | 'TURN_EDIT_HELD'
  | 'TURN_EDIT_HOLD_EXPIRED'
  | 'TURN_EDIT_HOLD_MISMATCH'
  | 'QUEUED_EDIT_HOLDS_UNSUPPORTED';

const HOLD_CODE_BY_REASON = new Map<string, HoldCode>(
  (
    [
      'TURN_EDIT_HELD',
      'TURN_EDIT_HOLD_EXPIRED',
      'TURN_EDIT_HOLD_MISMATCH',
    ] as const
  ).map((code) => [QUEUED_EDIT_HOLD_REJECTIONS[code], code]),
);

function transportError(
  payload: CanopyErrorPayload,
  coreError?: ConversationCoreError,
  send = false,
  earlierUnknown = false,
): ConversationTransportError {
  const status = STATUS_BY_KIND[payload.kind] ?? 500;
  const unconfirmed = earlierUnknown || isUnknownKeyedWriteOutcome(payload);
  const { details, retry } = payload;
  const code =
    typeof details === 'object' && details !== null
      ? Reflect.get(details, 'cloudCode')
      : undefined;
  const message =
    typeof code === 'string' || coreError !== undefined
      ? payload.message
      : GENERIC_FAILURE_MESSAGE;
  return new ConversationTransportError(message, {
    status,
    retryable:
      payload.retry.kind === 'same_request' ||
      payload.retry.kind === 'same_idempotency_key',
    uncertain: send
      ? status >= 500 || status === 408 || payload.kind === 'cancelled'
      : unconfirmed ||
        payload.kind === 'unavailable' ||
        payload.kind === 'deadline_exceeded',
    ...(send ? {} : { unconfirmed }),
    ...(send || !isQueueEditHoldEnded(details) || retry.kind !== 'never'
      ? {}
      : { holdGone: true }),
    ...(coreError === undefined ? {} : { coreError }),
    ...(typeof code === 'string' ? { code } : {}),
    ...('delayMs' in retry && typeof retry.delayMs === 'number'
      ? { retryAfterMs: retry.delayMs }
      : {}),
  });
}

export const WEB_CORE_OFFLINE_SEND =
  "Cloud chats are offline. Your message wasn't sent.";

export const RECIPIENT_QUEUE_REFUSAL =
  "Only this chat's owner can change its queued messages.";

const refusedHere = (message: string, status = 400) =>
  new ConversationTransportError(message, { status, retryable: false });

const offline = () => refusedHere(WEB_CORE_OFFLINE_SEND, 503);

export function webCoreQueueRoute(
  target: (chatId: string) => WebCoreQueueTarget | null,
  recheckShare?: (chatId: string) => Promise<{
    readonly workspaceId: string;
    readonly worktreeId: string;
  } | null>,
  connection?: () => WebCoreConnection | null,
): ConversationQueueRoute {
  const unknownCommands = createKeyedWriteHistory();
  const commandsOut = new Map<string, number>();
  const scoped = (to: WebCoreQueueTarget, entryId: string, key: string) => ({
    scope: { workspaceId: to.workspaceId, worktreeId: to.worktreeId },
    chatId: to.chatId,
    commandId: key,
    entryId,
    _meta: { idempotencyKey: key },
  });
  const route: ConversationQueueRoute = {
    send({ binding, input }) {
      const to = target(binding.chatId);
      const { content, thinkingEffort, cloudAttachments } = input;
      const connecting = to?.connection ?? connection?.() ?? null;
      if (connecting?.getSnapshot().state === 'connecting')
        return webCoreConnectSettled(connecting).then(() =>
          route.send({ binding, input }),
        );
      if (to === null) return Promise.reject(offline());
      const { state } = to.connection.getSnapshot();
      if (state === 'offline' || state === 'closed')
        return Promise.reject(offline());
      const advertised =
        to.connection.schemaRevision?.('core.chat.message.send') ?? 1;
      const needsRevision4 =
        input.retryUncertain === true || thinkingEffort === null;
      if (
        binding.protocolVersion !== 2 ||
        advertised < CORE_CHAT_MESSAGE_SEND_SCHEMA_REVISION ||
        (needsRevision4 &&
          advertised < CORE_CHAT_MESSAGE_SEND_THINKING_RESET_REVISION) ||
        typeof content !== 'string' ||
        (thinkingEffort !== undefined &&
          thinkingEffort !== null &&
          typeof thinkingEffort !== 'string')
      )
        return Promise.reject(refusedHere(GENERIC_FAILURE_MESSAGE));
      const key = input.clientRequestId;
      const modelConfig = {
        ...(thinkingEffort === undefined
          ? {}
          : { thinkingLevel: thinkingEffort }),
        ...(input.fastMode === undefined ? {} : { fastMode: input.fastMode }),
      };
      const params = SendParams.safeParse({
        scope: { workspaceId: to.workspaceId, worktreeId: to.worktreeId },
        chatId: to.chatId,
        commandId: key,
        messageId: key,
        _meta: { idempotencyKey: key },
        text: content,
        ...(cloudAttachments === undefined
          ? {}
          : {
              attachments: cloudAttachments.map((attachment) => ({
                attachmentId:
                  typeof attachment === 'object' && attachment !== null
                    ? Reflect.get(attachment, 'attachmentId')
                    : undefined,
              })),
            }),
        ...(input.modelDefinitionId === undefined
          ? {}
          : { model: input.modelDefinitionId }),
        ...(Object.keys(modelConfig).length === 0 ? {} : { modelConfig }),
        ...(input.fileReferences === undefined
          ? {}
          : { fileReferences: input.fileReferences }),
        ...(input.retryUncertain === true ? { retryUncertain: true } : {}),
        revision: needsRevision4
          ? CORE_CHAT_MESSAGE_SEND_THINKING_RESET_REVISION
          : CORE_CHAT_MESSAGE_SEND_SCHEMA_REVISION,
      });
      if (!params.success)
        return Promise.reject(refusedHere(GENERIC_FAILURE_MESSAGE));
      return (async () => {
        const deliver = (scope: {
          readonly workspaceId: string;
          readonly worktreeId: string;
        }) =>
          to.connection.invoker.request(
            'core.chat.message.send',
            {
              ...params.data,
              scope: {
                workspaceId: scope.workspaceId,
                worktreeId: scope.worktreeId,
              },
            },
            {
              headers: {
                ...secretRequestCapabilityHeaders(),
                [CLOUD_TURN_DELIVERY_ATTEMPT_HEADER]:
                  input.deliveryRetry === true ? 'retry' : 'initial',
              },
            },
          );
        let reply = await deliver(to);
        if (
          !reply.ok &&
          to.recipient === true &&
          reply.error.kind === 'not_found' &&
          reply.error.code === undefined &&
          recheckShare !== undefined
        ) {
          const moved = await recheckShare(binding.chatId);
          if (
            moved !== null &&
            (moved.workspaceId !== to.workspaceId ||
              moved.worktreeId !== to.worktreeId)
          )
            reply = await deliver(moved);
        }
        if (!reply.ok) throw transportError(reply.error, undefined, true);
        const receipt = SendReceipt.safeParse(reply.value).data;
        if (
          receipt?.sessionId === undefined ||
          receipt.entityId === undefined ||
          receipt.messageId === undefined ||
          (receipt.outcome !== 'applied' &&
            receipt.outcome !== 'already_applied')
        )
          throw new ConversationTransportError('Unreadable send receipt', {
            uncertain: true,
          });
        const { sessionId, commandId, entityId, messageId } = receipt;
        if (receipt.autoRouting !== undefined)
          noteWebCoreCloudChatAutoRouting(
            binding.chatId,
            messageId,
            receipt.autoRouting,
          );
        const value = parseConversationSendReceipt({
          protocolVersion: 2,
          sessionId,
          acceptedStateVersion: String(receipt.revision),
          replayed: receipt.outcome === 'already_applied',
          turn: {
            turnId: entityId,
            clientRequestId: commandId,
            userMessageId: messageId,
          },
          message: { id: messageId, clientRequestId: commandId, role: 'USER' },
          modelDefinitionId: receipt.modelDefinitionId,
          modelSelectionMode: receipt.modelSelectionMode,
          autoRouting: receipt.autoRouting,
          modelRoutingNotice: receipt.modelRoutingNotice,
          ...receipt.capabilities,
        });
        return sessionId === binding.sessionId
          ? { binding, value }
          : { binding, value, rebound: true as const };
      })();
    },

    command({ binding, turnId, operation, input }) {
      const to = target(binding.chatId);
      if (to === null) return Promise.reject(offline());
      if (to.recipient === true)
        return Promise.reject(refusedHere(RECIPIENT_QUEUE_REFUSAL, 403));
      const sendNow =
        input.interruptTurnId !== undefined || input.runOnKeptSettings === true;
      if (
        (operation === 'edit' && typeof input.content !== 'string') ||
        (sendNow &&
          (to.connection.schemaRevision?.('core.chat.queue.entry.force') ?? 1) <
            CORE_CHAT_QUEUE_ENTRY_FORCE_SEND_NOW_REVISION)
      )
        return Promise.reject(refusedHere(GENERIC_FAILURE_MESSAGE));
      const {
        content,
        holdId,
        commandId,
        expectedStateVersion,
        entryRevision,
      } = input;
      const recovered = (
        code: ConversationCommandRecoveredError['code'],
        details?: unknown,
      ) =>
        new ConversationCommandRecoveredError(
          code,
          expectedStateVersion,
          isQueueRetryExpired(details) ? 'retry_expired' : undefined,
        );
      return (async () => {
        const out = commandsOut.get(commandId) ?? 0;
        if (out > 0) unknownCommands.markUnknown(commandId);
        commandsOut.set(commandId, out + 1);
        const reply = await to.connection.invoker
          .request(METHOD[operation], {
            ...scoped(to, turnId, commandId),
            ...(entryRevision === undefined ? {} : { entryRevision }),
            ...(sendNow
              ? {
                  ...(input.interruptTurnId === undefined
                    ? {}
                    : { interruptTurnId: input.interruptTurnId }),
                  ...(input.runOnKeptSettings === true
                    ? { settings: 'kept' }
                    : {}),
                  revision: CORE_CHAT_QUEUE_ENTRY_FORCE_SEND_NOW_REVISION,
                }
              : {}),
            ...(operation === 'edit'
              ? {
                  mutation: {
                    kind: 'edit',
                    text: content,
                    ...(holdId === undefined ? {} : { acquisitionId: holdId }),
                  },
                }
              : {}),
          })
          .catch((error: unknown) => {
            unknownCommands.markUnknown(commandId);
            throw error;
          })
          .finally(() => {
            const left = (commandsOut.get(commandId) ?? 1) - 1;
            if (left > 0) commandsOut.set(commandId, left);
            else commandsOut.delete(commandId);
          });
        if (!reply.ok) {
          if (reply.error.code === 'core.chat.revisionConflict')
            throw recovered(
              'CONVERSATION_VERSION_CONFLICT',
              reply.error.details,
            );
          if (reply.error.code === 'core.chat.entryNotQueued')
            throw recovered('TURN_NOT_QUEUED');
          throw transportError(
            reply.error,
            undefined,
            false,
            unknownCommands.unknown(commandId, reply.error),
          );
        }
        unknownCommands.settle(commandId);
        if (CommandReceipt.safeParse(reply.value).data?.outcome === 'conflict')
          throw recovered('CONVERSATION_VERSION_CONFLICT');
        if (operation === 'edit') refreshWebCoreCloudChatQueue(binding.chatId);
      })();
    },

    editHold({ binding, turnId, stateVersion, input }) {
      const to = target(binding.chatId);
      if (to === null) return Promise.reject(offline());
      if (to.recipient === true)
        return Promise.reject(refusedHere(RECIPIENT_QUEUE_REFUSAL, 403));
      const holdError = (
        code: HoldCode | undefined,
        payload: CanopyErrorPayload,
      ) =>
        transportError(
          payload,
          code === undefined || stateVersion === null
            ? undefined
            : {
                code,
                metadata: {
                  protocolVersion: 2,
                  sessionId: binding.sessionId,
                  turnId,
                  stateVersion,
                },
              },
        );
      const key =
        input.operation === 'acquire' ? input.clientKey : crypto.randomUUID();
      return (async () => {
        const reply = await to.connection.invoker.request(
          'core.chat.queue.entry.update',
          {
            ...scoped(to, turnId, key),
            mutation: {
              kind: 'lock',
              locked: true,
              ...(input.operation === 'renew'
                ? { acquisitionId: input.holdId }
                : {}),
            },
          },
        );
        if (!reply.ok) {
          const details = reply.error.details;
          throw holdError(
            typeof details === 'object' &&
              details !== null &&
              Reflect.get(details, 'reason') === 'queued_edit_holds_unsupported'
              ? 'QUEUED_EDIT_HOLDS_UNSUPPORTED'
              : undefined,
            reply.error,
          );
        }
        const receipt = LockReceipt.safeParse(reply.value).data;
        if (receipt?.outcome === 'applied') {
          const { acquisitionId, expiresAt, serverTime } = receipt;
          if (
            typeof acquisitionId !== 'string' ||
            typeof expiresAt !== 'string' ||
            typeof serverTime !== 'string'
          )
            throw new Error('Unreadable queued edit hold');
          return {
            protocolVersion: 2 as const,
            sessionId: binding.sessionId,
            turnId,
            holdId: acquisitionId,
            expiresAt,
            serverTime,
          };
        }
        const reason = receipt?.reason ?? 'The entry could not be held.';
        throw holdError(HOLD_CODE_BY_REASON.get(reason), {
          kind: 'conflict',
          message: reason,
          retry: { kind: 'never' },
        });
      })();
    },

    releaseHold({ binding, turnId, holdId, keepalive }) {
      const to = target(binding.chatId);
      if (
        to === null ||
        to.recipient === true ||
        to.connection.getSnapshot().state !== 'online'
      )
        return Promise.resolve();
      const key = crypto.randomUUID();
      return (async () => {
        const reply = await to.connection.invoker.request(
          'core.chat.queue.entry.update',
          {
            ...scoped(to, turnId, key),
            mutation: { kind: 'lock', locked: false, acquisitionId: holdId },
          },
          keepalive === true ? { keepalive } : undefined,
        );
        if (!reply.ok) throw transportError(reply.error);
      })();
    },
  };
  return route;
}
