'use client';

import type { ReactNode } from 'react';
import { NoticeButton } from '@canopy/ui-shared';
import { WebErrorBanner } from '@/components/web-error-banner';

/** Fallback when a rejected send carries no reason of its own. */
export const GENERIC_SEND_FAILURE =
  "The desktop didn't receive the message. Try again.";
/** A first message the person stopped before the desktop sent it. */
export const WITHDRAWN_FIRST_MESSAGE = 'You stopped it before it was sent.';
/** Our own explanations show; any other reason is raw, behind Copy details. */
const AUTHORED_SEND_FAILURES: ReadonlySet<string> = new Set([
  GENERIC_SEND_FAILURE,
  WITHDRAWN_FIRST_MESSAGE,
]);

export function sendFailureMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : GENERIC_SEND_FAILURE;
}

export {
  sendResultError,
  isAuthoredSendFailure,
  RemoteControlSendRefusedError,
} from '@/lib/remote-control/chat-send-refusal';

/**
 * Desktop parity for a failed send: the desktop ends the turn and shows the
 * reason in the chat, so the portal must not keep a "Working…" turn alive for
 * a message the desktop never ran.
 */
export function SendFailureNotice({
  message,
  title = "Couldn't send your message.",
  authored: authoredByHost = false,
  onDismiss,
  onEdit,
}: {
  message: string;
  title?: string;
  /** The desktop wrote this sentence for people (a stable refusal). */
  authored?: boolean;
  onDismiss: () => void;
  /** Puts the message back in the composer to change and send again. */
  onEdit?: () => void;
}): ReactNode {
  const authored = authoredByHost || AUTHORED_SEND_FAILURES.has(message);
  return (
    <WebErrorBanner
      errorSource="remote-control-chat-send-error"
      className=""
      error={authored ? `${title} ${message}` : title}
      {...(authored || message === '' ? {} : { details: message })}
      blockMessageFromReplay
      onDismiss={onDismiss}
      dismissTestId="remote-control-chat-send-error-dismiss"
      testId="remote-control-chat-send-error"
      primaryAction={
        onEdit === undefined ? undefined : (
          <NoticeButton
            variant="primary"
            onClick={onEdit}
            data-testid="remote-control-chat-send-error-edit"
          >
            Edit
          </NoticeButton>
        )
      }
    />
  );
}
