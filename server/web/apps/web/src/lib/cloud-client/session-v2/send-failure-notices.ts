import {
  CONVERSATION_SESSION_REBOUND,
  ConversationTransportError,
} from '../transport/conversation-v2-transport-contract';
import { isDefinitiveCloudSendRefusal } from '../transport/send-error';
import type { DeliveryOutboxEntry } from './types';

export interface ConversationV2FailureNotice {
  readonly entry: DeliveryOutboxEntry;
  readonly refused: boolean;
}

export function isConversationV2SendRefusal(
  entry: DeliveryOutboxEntry,
): boolean {
  return (
    entry.status === 'failed' &&
    entry.attempts > 0 &&
    entry.lastErrorStatus !== undefined &&
    isDefinitiveCloudSendRefusal(entry.lastErrorStatus, entry.lastErrorCode)
  );
}

export const SEND_MAY_HAVE_SENT_NOTICE =
  "Your message may have sent. Try again checks first, so it won't send twice.";

export const CONVERSATION_DELIVERY_UNSAVED = 'conversation_delivery_unsaved';
export const DELIVERY_UNSAVED_NOTICE =
  "Couldn't save your message in this browser. Copy it, then reload the page to send it.";

export function holdsConversationBinding(
  entry: DeliveryOutboxEntry | undefined,
): boolean {
  return (
    entry?.status === 'queued' ||
    entry?.status === 'posting' ||
    entry?.status === 'uncertain' ||
    (entry?.status === 'failed' &&
      entry.lastErrorCode === CONVERSATION_DELIVERY_UNSAVED)
  );
}

export function deliveryFailureNotice(entry: DeliveryOutboxEntry): string {
  if (entry.status === 'uncertain') return SEND_MAY_HAVE_SENT_NOTICE;
  return entry.lastError ?? 'Could not send the message. Try again.';
}

export const QUEUE_COMMAND_UNCONFIRMED_NOTICE =
  "Couldn't confirm that. The queue now shows where things stand.";
export const QUEUE_EDIT_UNCONFIRMED_NOTICE =
  'Your edit may have saved. The queue now shows the current text.';
export const QUEUE_COMMAND_UNREADABLE_NOTICE =
  "Couldn't confirm that, and the queue can't be shown here.";
export const QUEUE_EDIT_UNREADABLE_NOTICE =
  "Your edit may have saved, but the queue can't be shown here.";

export const QUEUE_COMMAND_UNREAD_NOTICE =
  "Couldn't confirm that yet. Still checking the queue.";
export const QUEUE_EDIT_UNREAD_NOTICE =
  'Your edit may have saved. Still checking the queue before you can save again.';

export function queueCommandFailureNotice(
  error: unknown,
  operation: 'cancel' | 'force' | 'edit',
): string {
  if (
    error instanceof ConversationTransportError &&
    error.queueRead !== undefined
  )
    return operation === 'edit'
      ? QUEUE_EDIT_UNREAD_NOTICE
      : QUEUE_COMMAND_UNREAD_NOTICE;
  if (error instanceof ConversationTransportError && error.unconfirmed)
    return operation === 'edit'
      ? QUEUE_EDIT_UNCONFIRMED_NOTICE
      : QUEUE_COMMAND_UNCONFIRMED_NOTICE;
  return error instanceof Error ? error.message : 'The queue changed.';
}

export function createConversationV2FailureTracker(): {
  collect(
    entries: readonly DeliveryOutboxEntry[],
  ): ConversationV2FailureNotice[];
} {
  const seen = new Set<string>();
  return {
    collect(entries) {
      const notices: ConversationV2FailureNotice[] = [];
      for (const entry of entries) {
        if (
          entry.lastError === undefined ||
          entry.lastErrorCode === CONVERSATION_SESSION_REBOUND ||
          (entry.status !== 'failed' && entry.status !== 'uncertain')
        ) {
          continue;
        }
        const key = `${entry.clientRequestId}:${entry.attempts}`;
        if (seen.has(key)) continue;
        seen.add(key);
        notices.push({ entry, refused: isConversationV2SendRefusal(entry) });
      }
      return notices;
    },
  };
}
