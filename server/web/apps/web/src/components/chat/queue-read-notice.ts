import type { Dispatch, SetStateAction } from 'react';
import {
  QUEUE_COMMAND_UNCONFIRMED_NOTICE,
  QUEUE_EDIT_UNCONFIRMED_NOTICE,
  queueCommandFailureNotice,
} from '@/lib/cloud-client/session-v2/send-failure-notices';
import { ConversationTransportError } from '@/lib/cloud-client/transport/conversation-v2-transport-contract';

export type QueueCommand = 'cancel' | 'force' | 'edit';

/** The line once the queue is read again: it now shows what happened. */
export function queueShownNotice(operation: QueueCommand): string {
  return operation === 'edit'
    ? QUEUE_EDIT_UNCONFIRMED_NOTICE
    : QUEUE_COMMAND_UNCONFIRMED_NOTICE;
}

/**
 * Shows a queued message's failed command. One that may have landed while
 * its queue is still being read again says so, and once a read is in, says
 * the queue now shows what happened (CAN-7196).
 */
export function reportQueueCommandFailure(
  error: unknown,
  operation: QueueCommand,
  setSendError: Dispatch<SetStateAction<string | null>>,
): void {
  const notice = queueCommandFailureNotice(error, operation);
  setSendError(notice);
  if (
    !(error instanceof ConversationTransportError) ||
    error.queueRead === undefined
  )
    return;
  void error.queueRead.shown.then(() => {
    setSendError((current) =>
      current === notice ? queueShownNotice(operation) : current,
    );
  });
}
