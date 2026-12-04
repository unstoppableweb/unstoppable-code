// ---------------------------------------------------------------------------
// A cloud chat's queued messages over the web core (CAN-6092).
//
// A v2 binding's sends go over `core.chat.message.send` revision 2, whose
// receipt carries what REST's accepted turn did; its Cancel, Edit and Send
// now on a queued message call `core.chat.queue.entry.*` with the entry's
// revision (CAN-5841); and the editor's hold acquires, renews and releases as
// an update `lock`, timed by Core's clock from the receipt. The binding keeps
// its outbox, queue state and retry rules; only the request changes.
// Revision 4 of the send carries a thinking reset and the Retry of a send
// whose answer was lost, and revision 2 of the force a Send now that stops the
// running turn or runs on kept settings (CAN-6924). Nothing here falls back
// to REST (CAN-6924 R2): what the web core cannot carry (non-text content, a
// connection without those revisions, a chat off it) is refused here, and a
// recipient's queue commands and holds, the owner's alone, are refused here
// too. Reorder is local: it moves only sends Core has not accepted. A hold
// released as the page hides goes as a keepalive request, which outlives the
// page; one released as the binding tears down is an ordinary request, which
// the connection's close lets land; while the connection is not online the
// release is dropped, and Core's hold expiry ends it. While the connection is
// offline a send is refused, and one made during its first connect waits for
// it to settle (CAN-7248), a recipient's too while the connection has not yet
// said whether it serves their chat.
// ---------------------------------------------------------------------------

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

/** A chat on the live web core connection. */
export interface WebCoreQueueTarget extends WebCoreChatTarget {
  readonly connection: WebCoreConnection;
  /**
   * A shared chat's recipient (CAN-6924): their sends go over the web core,
   * while queue commands and edit holds, the owner's alone, are refused.
   */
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

// A no-longer-queued refusal has no Core code here (Core's carries the turn),
// so it reads as the generic hold failure.
const HOLD_CODE_BY_REASON = new Map<string, HoldCode>(
  (
    [
      'TURN_EDIT_HELD',
      'TURN_EDIT_HOLD_EXPIRED',
      'TURN_EDIT_HOLD_MISMATCH',
    ] as const
  ).map((code) => [QUEUED_EDIT_HOLD_REJECTIONS[code], code]),
);

/** A refusal as the REST transport's error, so the retry rules still read it. */
function transportError(
  payload: CanopyErrorPayload,
  coreError?: ConversationCoreError,
  /**
   * A send: uncertain on any 5xx or 408, as REST's send is (a cut-off answer
   * reads as internal), and when the connection closed under it (cancelled).
   */
  send = false,
  /**
   * A queue command whose earlier attempt under the same key ended unknown:
   * it stays unconfirmed however this one is answered (CAN-7196).
   */
  earlierUnknown = false,
): ConversationTransportError {
  const status = STATUS_BY_KIND[payload.kind] ?? 500;
  const unconfirmed = earlierUnknown || isUnknownKeyedWriteOutcome(payload);
  const { details, retry } = payload;
  // The REST route's own code, which the composer's copy and retry rules read.
  const code =
    typeof details === 'object' && details !== null
      ? Reflect.get(details, 'cloudCode')
      : undefined;
  // A refusal with no code the composer reads shows REST's generic copy, as
  // cloudRequestErrorFromWebCore does: raw server or Core text never shows
  // (CAN-6924). A route code or Core's own error keeps its message.
  const message =
    typeof code === 'string' || coreError !== undefined
      ? payload.message
      : GENERIC_FAILURE_MESSAGE;
  return new ConversationTransportError(message, {
    status,
    // Only a resend may follow; `after_refresh` reads the state again first.
    retryable:
      payload.retry.kind === 'same_request' ||
      payload.retry.kind === 'same_idempotency_key',
    // A keyed call with no answer may have applied: retried under its key.
    uncertain: send
      ? status >= 500 || status === 408 || payload.kind === 'cancelled'
      : unconfirmed ||
        payload.kind === 'unavailable' ||
        payload.kind === 'deadline_exceeded',
    // Only an answer that never came may read as unconfirmed; a refusal the
    // core answered keeps its own words (CAN-7196).
    ...(send ? {} : { unconfirmed }),
    // Core refused an edit for its ended hold: no attempt under the key
    // landed or can. Only that exact reason, asking for nothing again
    // (CAN-7196).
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

/** A v2 chat's send or continuation refused while the web core is offline (CAN-7248). */
export const WEB_CORE_OFFLINE_SEND =
  "Cloud chats are offline. Your message wasn't sent.";

/** A queued message's command or hold on a shared chat: its owner's alone (CAN-6924). */
export const RECIPIENT_QUEUE_REFUSAL =
  "Only this chat's owner can change its queued messages.";

/** A refusal made here, before anything is sent: nothing may have landed. */
const refusedHere = (message: string, status = 400) =>
  new ConversationTransportError(message, { status, retryable: false });

const offline = () => refusedHere(WEB_CORE_OFFLINE_SEND, 503);

/**
 * The queue route for the binding of `chatId` (the chat's external id);
 * `target` answers null while the chat is off the web core.
 */
export function webCoreQueueRoute(
  target: (chatId: string) => WebCoreQueueTarget | null,
  /**
   * A shared chat's scope once its recipient's listing is refetched, or null
   * when it no longer shares the chat (CAN-6924): the binding's own recheck.
   */
  recheckShare?: (chatId: string) => Promise<{
    readonly workspaceId: string;
    readonly worktreeId: string;
  } | null>,
  /**
   * The page's connection: a send with no target yet waits for its first
   * connect, as a recipient's does until it names their chat (CAN-6924).
   */
  connection?: () => WebCoreConnection | null,
): ConversationQueueRoute {
  // Queue commands whose answer never came, by key: Save again goes under
  // the same key, so a refusal of that retry proves nothing (CAN-7196).
  const unknownCommands = createKeyedWriteHistory();
  // Requests still out, by key. The host gives up on a command at its own
  // bound without stopping it, so Save again can send the same key while an
  // earlier attempt is still out: that attempt may land after the retry is
  // refused, so the key is unknown from then on (CAN-7196).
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
      // Offline, as on desktop, the send is refused (CAN-7248); its failed
      // row keeps the prompt and its Retry.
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
      // Revision 4 carries the Retry of a send whose answer was lost (looked
      // up by its key first, as REST's route does, so the replay keeps its
      // first bundle) and a null effort, the thinking reset (CAN-6924).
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
      // Anything the web core's send cannot carry is refused.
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
            // This browser can answer the agent's secret requests.
            {
              headers: {
                ...secretRequestCapabilityHeaders(),
                [CLOUD_TURN_DELIVERY_ATTEMPT_HEADER]:
                  input.deliveryRetry === true ? 'retry' : 'initial',
              },
            },
          );
        let reply = await deliver(to);
        // A recipient's chat whose task moved (its owner closed the root) is
        // refused by its old scope before anything runs, until the listing
        // names the new one (CAN-6924). Still shared under another scope, it
        // goes once more under the same key; otherwise the refusal stands.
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
          // Its turn is unknown: a retry under its key finds it.
          throw new ConversationTransportError('Unreadable send receipt', {
            uncertain: true,
          });
        const { sessionId, commandId, entityId, messageId } = receipt;
        // The chat's thread writes its transcript: its timer takes the chip.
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
        // Another session took it (a worktree rebuild): delivered, and the
        // binding follows, as REST's sessionRebound says.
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
      // Send now that stops the running turn or runs on kept settings needs
      // the force's revision 2 (CAN-6924).
      const sendNow =
        input.interruptTurnId !== undefined || input.runOnKeptSettings === true;
      if (
        (operation === 'edit' && typeof input.content !== 'string') ||
        (sendNow &&
          (to.connection.schemaRevision?.('core.chat.queue.entry.force') ?? 1) <
            CORE_CHAT_QUEUE_ENTRY_FORCE_SEND_NOW_REVISION)
      )
        return Promise.reject(refusedHere(GENERIC_FAILURE_MESSAGE));
      // The revision is fixed on the command with its id, so a retry under
      // the same key sends the same params (an edit that applied but lost
      // its answer replays rather than reading as key reuse).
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
        // A stale entry revision: the entry was edited since this tab read it.
        if (CommandReceipt.safeParse(reply.value).data?.outcome === 'conflict')
          throw recovered('CONVERSATION_VERSION_CONFLICT');
        // An edit moves the entry's text and revision, not the queued ids
        // the thread follows: its queue reads them again (CAN-6509).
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
      // An acquire keeps the hold client's key, so a keyed retry replays the
      // same hold, as REST's clientKey does; each renew is its own call.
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
      // Unless online nothing is sent: Core's hold expiry ends it (CAN-6924).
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
