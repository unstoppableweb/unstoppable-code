import {
  CONVERSATION_SESSION_REBOUND,
  ConversationTransportError,
} from '../transport/conversation-v2-transport-contract';
import { isDefinitiveCloudSendRefusal } from '../transport/send-error';
import type { DeliveryOutboxEntry } from './types';

export interface ConversationV2FailureNotice {
  readonly entry: DeliveryOutboxEntry;
  /** See `isConversationV2SendRefusal`. */
  readonly refused: boolean;
}

/**
 * A delivery the server refused outright after this tab sent it: nothing was
 * posted and nothing retries it, so its draft may go back to the composer
 * (CAN-6401).
 */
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

/**
 * A delivery whose answer never came may have been posted (CAN-7196): the
 * composer says so, never that it failed, and its Try again checks first.
 */
export const SEND_MAY_HAVE_SENT_NOTICE =
  "Your message may have sent. Try again checks first, so it won't send twice.";

/** A send that failed because this page can't cache the chat (CAN-6871). */
export const CONVERSATION_DELIVERY_UNSAVED = 'conversation_delivery_unsaved';
// The message was never saved, so a reload loses it: ask to copy it first.
export const DELIVERY_UNSAVED_NOTICE =
  "Couldn't save your message in this browser. Copy it, then reload the page to send it.";

/**
 * Whether a delivery keeps its chat's binding: unbinding would cancel its
 * retry (CAN-6092), or drop a failed send only this page holds (CAN-6871).
 */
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

/** The composer's line for a delivery the tracker collected. */
export function deliveryFailureNotice(entry: DeliveryOutboxEntry): string {
  if (entry.status === 'uncertain') return SEND_MAY_HAVE_SENT_NOTICE;
  return entry.lastError ?? 'Could not send the message. Try again.';
}

/** A queued message's Cancel or Run now whose answer never came (CAN-7196). */
export const QUEUE_COMMAND_UNCONFIRMED_NOTICE =
  "Couldn't confirm that. The queue now shows where things stand.";
/** A queued message's edit whose answer never came (CAN-7196). */
export const QUEUE_EDIT_UNCONFIRMED_NOTICE =
  'Your edit may have saved. The queue now shows the current text.';
/**
 * A queued message's Cancel or Run now whose answer never came, on a chat
 * whose queue can't be read again (one message too large; CAN-6924).
 */
export const QUEUE_COMMAND_UNREADABLE_NOTICE =
  "Couldn't confirm that, and the queue can't be shown here.";
/** The same for an edit that may have saved (CAN-6924). */
export const QUEUE_EDIT_UNREADABLE_NOTICE =
  "Your edit may have saved, but the queue can't be shown here.";

/**
 * A queued message's Cancel or Run now that may have landed, while its queue
 * is still being read again (CAN-7196).
 */
export const QUEUE_COMMAND_UNREAD_NOTICE =
  "Couldn't confirm that yet. Still checking the queue.";
/**
 * A queued message's edit that may have saved, while its queue is still being
 * read again: Save waits until the queue shows (CAN-7196).
 */
export const QUEUE_EDIT_UNREAD_NOTICE =
  'Your edit may have saved. Still checking the queue before you can save again.';

/** The composer's line for a queued message's Cancel, Run now or edit that threw. */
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
          // Delivered on the chat's new session (REG-3022 C3): no failure.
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
